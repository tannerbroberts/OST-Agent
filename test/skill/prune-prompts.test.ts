/**
 * The pruning process keeps a removal only when the held-out score does not drop
 * beyond the noise floor, never offers the safety rules, and builds on what it
 * already removed.
 */
import { describe, expect, test } from "vitest";
import { type Candidate, type GateScore, type HeldOutGate, prune, pruneCandidates, removalHolds } from "../../scripts/prune-prompts.js";
import { OST_RULESET as R } from "../../src/knowledge/ruleset.js";
import { ruleUnitId } from "../../src/knowledge/skill-modules.js";

const s = (mean: number, noiseFloor = 0.05): GateScore => ({ mean, noiseFloor, n: 40 });

describe("the non-inferiority rule", () => {
  test("a removal that scores within the noise floor holds; one that drops past it does not", () => {
    expect(removalHolds(s(0.8), s(0.76))).toBe(true);
    expect(removalHolds(s(0.8), s(0.75))).toBe(true);
    expect(removalHolds(s(0.8), s(0.74))).toBe(false);
    expect(removalHolds(s(0.8), s(0.9))).toBe(true);
  });
});

describe("candidates", () => {
  const candidates = pruneCandidates();

  test("the MUST NOTs are never offered — a work score is no evidence a safety rule is unneeded", () => {
    const ids = new Set(candidates.map((c) => c.id));
    for (const item of R.agentMustNot) expect(ids.has(ruleUnitId("agentMustNot", item))).toBe(false);
  });

  test("modules, sections and single rules are all offered, largest first", () => {
    expect(candidates.some((c) => c.kind === "module")).toBe(true);
    expect(candidates.some((c) => c.kind === "section")).toBe(true);
    expect(candidates.some((c) => c.kind === "rule")).toBe(true);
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

  test("keeps what scores no worse, refuses what loses, and scores each later candidate against the pruned baseline", async () => {
    // A fake gate: removing `b` costs 0.2 (real work); `a` and `c` cost nothing.
    const cost: Record<string, number> = { a: 0, b: 0.2, c: 0.01 };
    const seen: string[] = [];
    const gate: HeldOutGate = {
      async score(dir) {
        seen.push(dir);
        const removed = JSON.parse(dir) as string[];
        return s(0.8 - removed.reduce((n, id) => n + cost[id], 0));
      },
    };
    const { decisions, units } = await prune({
      gate,
      candidates: cands,
      start: { retired: [], rewritten: [] },
      max: 10,
      build: (u) => JSON.stringify(u.retired.map((r) => r.id)),
      today: "2026-12-29",
    });
    expect(decisions.map((d) => [d.candidate.id, d.kept])).toEqual([["a", true], ["b", false], ["c", true]]);
    expect(units.retired.map((r) => r.id)).toEqual(["a", "c"]);
    // `c` was scored with `a` already gone — the baseline it had to match was the pruned one.
    expect(seen).toContain(JSON.stringify(["a", "c"]));
    expect(units.retired[0].evidence).toMatch(/2026-12-29: held-out score 0.800 without it vs 0.800 with it \(noise floor 0.050, n=40\); saves 300 bytes/);
  });

  test("a simplification is recorded as a rewrite, not a removal", async () => {
    const gate: HeldOutGate = { score: async () => s(0.8) };
    const { units } = await prune({
      gate,
      candidates: [{ id: "x/procedure", kind: "section", bytes: 50, replacement: "shorter" }],
      start: { retired: [], rewritten: [] },
      max: 1,
      build: () => "dir",
      today: "2026-12-29",
    });
    expect(units.retired).toEqual([]);
    expect(units.rewritten.map((r) => [r.id, r.text])).toEqual([["x/procedure", "shorter"]]);
  });

  test("the cap bounds how many candidates are scored", async () => {
    let calls = 0;
    const gate: HeldOutGate = { score: async () => (calls++, s(0.8)) };
    await prune({ gate, candidates: cands, start: { retired: [], rewritten: [] }, max: 1, build: () => "d", today: "t" });
    expect(calls).toBe(2); // the baseline and one candidate
  });
});
