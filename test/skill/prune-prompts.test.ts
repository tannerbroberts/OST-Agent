/**
 * The pruning process keeps a removal only when the held-out gate says results
 * did not drop beyond its noise floor, treats too little data as no, never
 * offers the safety rules, and builds on what it already removed.
 */
import { describe, expect, test } from "vitest";
import { type Candidate, type GateComparison, type HeldOutGate, prune, pruneCandidates, removalHolds } from "../../scripts/prune-prompts.js";
import { OST_RULESET as R } from "../../src/knowledge/ruleset.js";
import { ruleUnitId } from "../../src/knowledge/skill-modules.js";

const scored = (meanDiff: number, noiseFloor = 0.05): GateComparison => ({
  status: "scored",
  meanDiff,
  noiseFloor,
  nTasks: 8,
  baselineVersion: "h-base",
  candidateVersion: "h-cand",
  reasons: [],
});

describe("the non-inferiority rule", () => {
  test("a removal within the noise floor holds; one that loses past it does not", () => {
    expect(removalHolds(scored(-0.04))).toBe(true);
    expect(removalHolds(scored(-0.05))).toBe(true);
    expect(removalHolds(scored(-0.06))).toBe(false);
    expect(removalHolds(scored(0.1))).toBe(true);
  });

  test("too little held-out data is never a pass, whatever the numbers", () => {
    expect(removalHolds({ ...scored(0.5), status: "insufficient-data" })).toBe(false);
  });
});

describe("candidates", () => {
  const candidates = pruneCandidates();

  test("the MUST NOTs are never offered — a work score is no evidence a safety rule is unneeded", () => {
    const ids = new Set(candidates.map((c) => c.id));
    for (const item of R.agentMustNot) expect(ids.has(ruleUnitId("agentMustNot", item))).toBe(false);
  });

  test("modules, sections and single rules are all offered, largest first", () => {
    for (const kind of ["module", "section", "rule"] as const) expect(candidates.some((c) => c.kind === kind)).toBe(true);
    for (let i = 1; i < candidates.length; i++) expect(candidates[i - 1].bytes).toBeGreaterThanOrEqual(candidates[i].bytes);
  });

  test("every candidate id is unique, so retiring one cannot retire another", () => {
    expect(new Set(candidates.map((c) => c.id)).size).toBe(candidates.length);
  });
});

describe("one pruning pass", () => {
  const cands: Candidate[] = [
    { id: "a", kind: "module", bytes: 300 },
    { id: "b", kind: "section", bytes: 200 },
    { id: "c", kind: "rule", bytes: 100 },
  ];
  // A "directory" here is the JSON list of what it has removed.
  const build = (u: { retired: { id: string }[] }) => JSON.stringify(u.retired.map((r) => r.id));

  test("keeps what scores no worse, refuses what loses, and compares each later candidate against the pruned baseline", async () => {
    // Removing `b` costs 0.2 (real work); `a` and `c` cost nothing measurable.
    const cost: Record<string, number> = { a: 0, b: 0.2, c: 0.01 };
    const pairs: [string, string][] = [];
    const gate: HeldOutGate = {
      async compare(baseDir, candDir) {
        pairs.push([baseDir, candDir]);
        const added = (JSON.parse(candDir) as string[]).filter((id) => !(JSON.parse(baseDir) as string[]).includes(id));
        return scored(-added.reduce((n, id) => n + cost[id], 0));
      },
    };
    const { decisions, units } = await prune({ gate, candidates: cands, start: { retired: [], rewritten: [] }, max: 10, build, today: "2026-12-29" });
    expect(decisions.map((d) => [d.candidate.id, d.kept])).toEqual([["a", true], ["b", false], ["c", true]]);
    expect(units.retired.map((r) => r.id)).toEqual(["a", "c"]);
    // `c` was compared with `a` already gone on both sides.
    expect(pairs).toContainEqual([JSON.stringify(["a"]), JSON.stringify(["a", "c"])]);
    expect(units.retired[0].evidence).toMatch(/^2026-12-29: held-out h-cand vs h-base: mean difference 0\.0000, noise floor 0\.0500, 8 tasks; saves 300 bytes$/);
  });

  test("with no held-out runs in the ledger, nothing is removed and each candidate says what it needs", async () => {
    const lines: string[] = [];
    const gate: HeldOutGate = { compare: async () => ({ ...scored(0), status: "insufficient-data", reasons: ["no held-out runs"] }) };
    const { units } = await prune({ gate, candidates: cands, start: { retired: [], rewritten: [] }, max: 3, build, today: "t", log: (l) => lines.push(l) });
    expect(units.retired).toEqual([]);
    expect(lines.every((l) => /^unscored .* needs held-out runs of h-cand against h-base$/.test(l))).toBe(true);
  });

  test("a simplification is recorded as a rewrite, not a removal", async () => {
    const gate: HeldOutGate = { compare: async () => scored(0) };
    const { units } = await prune({
      gate,
      candidates: [{ id: "x/procedure", kind: "section", bytes: 50, replacement: "shorter" }],
      start: { retired: [], rewritten: [] },
      max: 1,
      build: () => "[]",
      today: "2026-12-29",
    });
    expect(units.retired).toEqual([]);
    expect(units.rewritten.map((r) => [r.id, r.text])).toEqual([["x/procedure", "shorter"]]);
  });

  test("the cap bounds how many candidates are compared", async () => {
    let calls = 0;
    const gate: HeldOutGate = { compare: async () => (calls++, scored(0)) };
    await prune({ gate, candidates: cands, start: { retired: [], rewritten: [] }, max: 1, build: () => "[]", today: "t" });
    expect(calls).toBe(1);
  });
});
