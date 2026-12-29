import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  HARNESS_GATE_CONFIG_PATH,
  isHarnessPath,
  loadHarnessGateConfig,
  matchesGlob,
  parseHarnessGateConfig,
  type HarnessGateConfig,
} from "../../src/eval/harness-gate/config.js";
import { harnessVersionAtRef, harnessVersionOfWorktree } from "../../src/eval/harness-gate/version.js";
import { devSplitOnly, isHeldOut, splitOf } from "../../src/eval/harness-gate/split.js";
import { appendOnlyViolations, opaqueId, parseLedger, type ScoreRecord } from "../../src/eval/harness-gate/ledger.js";
import { minimumDetectableEffect, pooledWithinSd, signFlipTest, tasksNeeded } from "../../src/eval/harness-gate/stats.js";
import { evaluateHarnessChange } from "../../src/eval/harness-gate/gate.js";
import { changeScope, enforcementFor, hasTrailer, policyViolations } from "../../src/eval/harness-gate/policy.js";
import { CONDITIONAL_GATES } from "../../src/release/gates.declared.js";

/**
 * The harness gate: a telemetry-driven change to the harness merges only if it
 * beats the baseline on held-out tasks, beyond the run-to-run noise floor, at
 * the configured significance level. These tests hold each part to that claim,
 * and the last block runs the real script against a scratch repository so the
 * exit code CI reads is the thing under test.
 */

const REPO = path.join(__dirname, "..", "..");
const CONFIG = loadHarnessGateConfig(REPO);

/** Group names on each side of the committed split, found rather than assumed. */
function groupsOn(side: "heldout" | "dev", count: number, config: HarnessGateConfig = CONFIG): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < count; i++) if (splitOf(`group-${i}`, config) === side) out.push(`group-${i}`);
  return out;
}

const BASE = "h-000000000000";
const CAND = "h-111111111111";

function runs(harness: string, group: string, task: string, scores: number[]): ScoreRecord[] {
  return scores.map((score, i) => ({ ts: `2026-12-29T00:00:0${i}Z`, harness, metric: "tree-score", group, task, score }));
}

/** Eight held-out tasks over two groups; baseline noise ±0.01, candidate shifted by `lift`. */
function scenario(lift: number, groups = groupsOn("heldout", 2)): ScoreRecord[] {
  const recs: ScoreRecord[] = [];
  for (let t = 0; t < 8; t++) {
    const g = groups[t % groups.length]!;
    const level = 0.4 + 0.05 * t; // tasks differ in difficulty; pairing removes it
    recs.push(...runs(BASE, g, `t${t}`, [level - 0.01, level, level + 0.01]));
    recs.push(...runs(CAND, g, `t${t}`, [level + lift - 0.01, level + lift, level + lift + 0.01]));
  }
  return recs;
}

describe("config", () => {
  test("the committed config parses, and every harness pattern matches a real file", () => {
    const tracked = execFileSync("git", ["ls-files"], { cwd: REPO }).toString().split("\n").filter(Boolean);
    for (const pattern of CONFIG.harnessPaths) {
      // A typo here would silently take a part of the harness out of the version.
      expect(tracked.some((f) => matchesGlob(f, pattern)), pattern).toBe(true);
    }
    expect(CONFIG.test.alpha).toBe(0.05);
  });

  test("ost-agent ship runs the gate for every harness file and the ledger", () => {
    // gates.declared.ts takes no imports, so its trigger mirrors harnessPaths by
    // hand; this is what stops the two drifting apart.
    const gate = CONDITIONAL_GATES.find((g) => g.name === "harness-gate")!;
    expect(gate.argv).toEqual(["npm", "run", "--silent", "harness-gate", "--", "check", "--base", "origin/main"]);
    const tracked = execFileSync("git", ["ls-files"], { cwd: REPO }).toString().split("\n").filter(Boolean);
    const missed = tracked.filter((f) => isHarnessPath(f, CONFIG) && !gate.when([f]));
    expect(missed).toEqual([]);
    expect(gate.when([CONFIG.ledger])).toBe(true);
    expect(gate.when(["README.md", "src/ost/search.ts"])).toBe(false);
  });

  test("glob semantics: ** crosses directories, * does not", () => {
    expect(matchesGlob("src/loop/a.ts", "src/loop/**")).toBe(true);
    expect(matchesGlob("src/loop/x/y.ts", "src/loop/**")).toBe(true);
    expect(matchesGlob("src/looping.ts", "src/loop/**")).toBe(false);
    expect(matchesGlob("src/loop/x/y.ts", "src/loop/*")).toBe(false);
    expect(matchesGlob("a/b/c.md", "**/c.md")).toBe(true);
    expect(matchesGlob("c.md", "**/c.md")).toBe(true);
  });

  test("an invalid config names its problem", () => {
    const bad = JSON.parse(fs.readFileSync(path.join(REPO, HARNESS_GATE_CONFIG_PATH), "utf8"));
    bad.test.alpha = 0.9;
    expect(() => parseHarnessGateConfig(JSON.stringify(bad))).toThrow(/test\.alpha/);
  });

  test("the gate's own files are guarded, and the ledger is not harness", () => {
    expect(isHarnessPath("src/knowledge/ruleset.ts", CONFIG)).toBe(true);
    expect(isHarnessPath(CONFIG.ledger, CONFIG)).toBe(false);
    expect(changeScope(["eval/harness-gate.json"], CONFIG).guardedFiles).toEqual(["eval/harness-gate.json"]);
  });
});

describe("split", () => {
  test("assignment is a fixed function of the group name and close to the configured share", () => {
    const names = Array.from({ length: 2000 }, (_, i) => `project-${i}`);
    const held = names.filter((n) => isHeldOut(n, CONFIG)).length / names.length;
    expect(Math.abs(held - CONFIG.split.heldOutPercent / 100)).toBeLessThan(0.04);
    // Same answer every time; and a different salt gives a different split.
    expect(names.map((n) => splitOf(n, CONFIG))).toEqual(names.map((n) => splitOf(n, CONFIG)));
    const other = { split: { ...CONFIG.split, salt: "another" } };
    expect(names.some((n) => splitOf(n, CONFIG) !== splitOf(n, other))).toBe(true);
  });

  test("devSplitOnly drops every held-out record", () => {
    const [h] = groupsOn("heldout", 1);
    const [d] = groupsOn("dev", 1);
    const kept = devSplitOnly([{ group: h! }, { group: d! }], CONFIG);
    expect(kept).toEqual([{ group: d }]);
  });
});

describe("ledger", () => {
  test("project and task names never reach the public ledger", () => {
    const id = opaqueId("group", "my-private-project");
    expect(id).toMatch(/^g-[0-9a-f]{12}$/);
    expect(opaqueId("group", id)).toBe(id);
    expect(opaqueId("task", "my-private-project/t1")).toMatch(/^t-[0-9a-f]{12}$/);
  });

  test("only appends pass", () => {
    expect(appendOnlyViolations("a\nb\n", "a\nb\nc\n")).toEqual([]);
    expect(appendOnlyViolations("a\nb\n", "a\nB\nc\n")).toHaveLength(1);
    expect(appendOnlyViolations("a\nb\n", "a\n")[0]).toMatch(/shrank/);
  });

  test("unparseable or malformed lines are reported, never skipped silently", () => {
    const { records, bad } = parseLedger(
      [JSON.stringify(runs(BASE, "g", "t", [0.5])[0]), "{not json", JSON.stringify({ harness: "v1" })].join("\n"),
    );
    expect(records).toHaveLength(1);
    expect(bad.map((b) => b.line)).toEqual([2, 3]);
  });
});

describe("stats", () => {
  test("exact sign-flip: five positive differences give p = 1/32", () => {
    const r = signFlipTest([1, 2, 3, 4, 5], { exactUpTo: 20, draws: 1000, seed: 1 });
    expect(r.exact).toBe(true);
    expect(r.p).toBeCloseTo(1 / 32, 12);
    expect(r.minAttainableP).toBeCloseTo(1 / 32, 12);
  });

  test("a symmetric set of differences is nowhere near significant", () => {
    expect(signFlipTest([1, -1, 2, -2, 3, -3], { exactUpTo: 20, draws: 1000, seed: 1 }).p).toBeGreaterThan(0.5);
  });

  test("the sampled test is reproducible under its seed", () => {
    const diffs = Array.from({ length: 30 }, (_, i) => Math.sin(i) + 0.3);
    const a = signFlipTest(diffs, { exactUpTo: 20, draws: 5000, seed: 7 });
    const b = signFlipTest(diffs, { exactUpTo: 20, draws: 5000, seed: 7 });
    expect(a.exact).toBe(false);
    expect(a.p).toBe(b.p);
  });

  test("pooled within-task SD removes task difficulty", () => {
    const { sd, df } = pooledWithinSd([[0.1, 0.2, 0.3], [0.8, 0.9, 1.0], [5]]);
    expect(df).toBe(4);
    expect(sd).toBeCloseTo(0.1, 12);
  });

  test("power arithmetic: more spread needs more tasks; alpha sets a floor on the count", () => {
    expect(tasksNeeded(0.05, 0.1, 0.05, 0.8)).toBeGreaterThan(tasksNeeded(0.05, 0.05, 0.05, 0.8));
    expect(tasksNeeded(10, 0.0001, 0.05, 0.8)).toBe(5); // 2^-5 is the first p ≤ 0.05
    expect(minimumDetectableEffect(16, 0.1, 0.05, 0.8)).toBeCloseTo(((1.6449 + 0.8416) * 0.1) / 4, 3);
  });
});

describe("verdict", () => {
  test("a clear improvement on held-out tasks passes", () => {
    const v = evaluateHarnessChange({ config: CONFIG, records: scenario(0.05), baseline: BASE, candidate: CAND });
    expect(v.status).toBe("pass");
    expect(v.pairs).toHaveLength(8);
    expect(v.test!.p).toBeCloseTo(1 / 256, 12);
    expect(v.meanDiff).toBeGreaterThan(v.noiseFloor);
  });

  test("an improvement smaller than run-to-run noise fails, however consistent", () => {
    // Every task improves by 0.005; the noise floor is 0.01 × √(2/3) ≈ 0.0082.
    const v = evaluateHarnessChange({ config: CONFIG, records: scenario(0.005), baseline: BASE, candidate: CAND });
    expect(v.status).toBe("below-noise-floor");
    expect(v.passed).toBe(false);
  });

  test("a large but inconsistent change fails the significance test", () => {
    const recs = scenario(0).map((r) => {
      if (r.harness !== CAND) return r;
      const t = Number(r.task.slice(1));
      return { ...r, score: r.score + (t % 2 === 0 ? 0.2 : -0.15) };
    });
    const v = evaluateHarnessChange({ config: CONFIG, records: recs, baseline: BASE, candidate: CAND });
    expect(v.meanDiff).toBeGreaterThan(v.noiseFloor);
    expect(v.status).toBe("not-significant");
  });

  test("scores on dev-split groups never count, however good", () => {
    const v = evaluateHarnessChange({ config: CONFIG, records: scenario(0.2, groupsOn("dev", 2)), baseline: BASE, candidate: CAND });
    expect(v.status).toBe("insufficient-data");
    expect(v.devRecordsIgnored).toBe(48);
  });

  test("too few runs per task, too few tasks, or one group: insufficient data, which fails", () => {
    const thin = scenario(0.05).filter((r) => !(r.harness === BASE && r.ts.endsWith("02Z")));
    expect(evaluateHarnessChange({ config: CONFIG, records: thin, baseline: BASE, candidate: CAND }).status).toBe("insufficient-data");
    const oneGroup = scenario(0.05, groupsOn("heldout", 1));
    const v = evaluateHarnessChange({ config: CONFIG, records: oneGroup, baseline: BASE, candidate: CAND });
    expect(v.status).toBe("insufficient-data");
    expect(v.reasons.join(" ")).toMatch(/1 held-out group/);
    expect(evaluateHarnessChange({ config: CONFIG, records: [], baseline: BASE, candidate: CAND }).passed).toBe(false);
  });

  test("lower-is-better metrics flip the sign", () => {
    const config = { ...CONFIG, metric: { name: "tree-score", higherIsBetter: false } };
    expect(evaluateHarnessChange({ config, records: scenario(0.05), baseline: BASE, candidate: CAND }).passed).toBe(false);
    expect(evaluateHarnessChange({ config, records: scenario(-0.05), baseline: BASE, candidate: CAND }).status).toBe("pass");
  });

  test("an unchanged harness is not gated", () => {
    expect(evaluateHarnessChange({ config: CONFIG, records: [], baseline: BASE, candidate: BASE }).status).toBe("no-harness-change");
  });
});

describe("policy", () => {
  test("harness and gate in one change is a violation; either alone is not", () => {
    const both = changeScope(["src/loop/state.ts", "eval/harness-gate.json"], CONFIG);
    expect(policyViolations(both, [])).toHaveLength(1);
    expect(policyViolations(changeScope(["src/loop/state.ts"], CONFIG), [])).toEqual([]);
    expect(policyViolations(changeScope(["eval/harness-gate.json"], CONFIG), [])).toEqual([]);
  });

  test("telemetry-driven mode enforces on a marker and only on one", () => {
    expect(enforcementFor({ branch: "improve/shorter-skill" }, CONFIG).enforced).toBe(true);
    expect(enforcementFor({ labels: ["telemetry-driven"] }, CONFIG).enforced).toBe(true);
    expect(enforcementFor({ commitMessages: ["fix: x\n\nTelemetry-Driven: yes\n"] }, CONFIG).enforced).toBe(true);
    expect(enforcementFor({ branch: "fix-loop", commitMessages: ["fix: x"] }, CONFIG).enforced).toBe(false);
    expect(enforcementFor({}, { ...CONFIG, enforce: { ...CONFIG.enforce, mode: "all" } }).enforced).toBe(true);
    expect(hasTrailer("Telemetry-Driven: no", "Telemetry-Driven")).toBe(false);
  });
});

describe("version and the check command, in a scratch repository", () => {
  const SCRIPT = path.join(REPO, "scripts", "harness-gate.ts");
  const TSX = path.join(REPO, "node_modules", ".bin", "tsx");

  function scratch(): { dir: string; git: (...a: string[]) => string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-gate-"));
    const git = (...a: string[]) =>
      execFileSync("git", a, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString();
    git("init", "-q", "-b", "main");
    fs.mkdirSync(path.join(dir, "eval"));
    fs.mkdirSync(path.join(dir, "src", "loop"), { recursive: true });
    fs.copyFileSync(path.join(REPO, HARNESS_GATE_CONFIG_PATH), path.join(dir, HARNESS_GATE_CONFIG_PATH));
    fs.writeFileSync(path.join(dir, "eval", "harness-scores.jsonl"), "");
    fs.writeFileSync(path.join(dir, "src", "loop", "pass.ts"), "export const prompt = 'v1';\n");
    fs.writeFileSync(path.join(dir, "README.md"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    return { dir, git };
  }

  function check(dir: string, ...args: string[]) {
    return spawnSync(TSX, [SCRIPT, "check", "--base", "main", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_HEAD_REF: "" } });
  }

  test("the version follows harness files only, and the worktree agrees with the commit", () => {
    const { dir, git } = scratch();
    const config = loadHarnessGateConfig(dir);
    const v0 = harnessVersionAtRef(dir, "HEAD", config).version;
    expect(harnessVersionOfWorktree(dir, config).version).toBe(v0);
    fs.writeFileSync(path.join(dir, "README.md"), "changed\n");
    expect(harnessVersionOfWorktree(dir, config).version).toBe(v0);
    fs.writeFileSync(path.join(dir, "src", "loop", "pass.ts"), "export const prompt = 'v2';\n");
    const v1 = harnessVersionOfWorktree(dir, config).version;
    expect(v1).not.toBe(v0);
    git("commit", "-qam", "v2");
    expect(harnessVersionAtRef(dir, "HEAD", config).version).toBe(v1);
  });

  test("a telemetry-driven harness change with no held-out scores is blocked; an unmarked one is reported, not blocked", () => {
    const { dir, git } = scratch();
    git("checkout", "-qb", "improve/tighter-prompt");
    fs.writeFileSync(path.join(dir, "src", "loop", "pass.ts"), "export const prompt = 'v2';\n");
    git("commit", "-qam", "tighten the prompt");
    const blocked = check(dir, "--branch", "improve/tighter-prompt");
    expect(blocked.status, blocked.stderr).toBe(1);
    expect(blocked.stdout).toMatch(/BLOCKED/);
    expect(blocked.stdout).toMatch(/Not enough held-out scores/);

    const reported = check(dir, "--branch", "hand-fix");
    expect(reported.status, reported.stderr).toBe(0);
    expect(reported.stdout).toMatch(/report only/);
  });

  test("changing the gate in the same change as the harness, or rewriting the ledger, blocks", () => {
    const { dir, git } = scratch();
    fs.writeFileSync(path.join(dir, "eval", "harness-scores.jsonl"), JSON.stringify(runs(BASE, "g", "t", [0.5])[0]) + "\n");
    git("commit", "-qam", "a score");
    git("checkout", "-qb", "loosen");
    fs.writeFileSync(path.join(dir, "src", "loop", "pass.ts"), "export const prompt = 'v2';\n");
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, HARNESS_GATE_CONFIG_PATH), "utf8"));
    cfg.test.alpha = 0.4;
    fs.writeFileSync(path.join(dir, HARNESS_GATE_CONFIG_PATH), JSON.stringify(cfg));
    fs.writeFileSync(path.join(dir, "eval", "harness-scores.jsonl"), JSON.stringify(runs(BASE, "g", "t", [0.9])[0]) + "\n");
    git("commit", "-qam", "loosen and rescore");
    const r = check(dir);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toMatch(/gate's own definition/);
    expect(r.stdout).toMatch(/record 1 was changed/);
  });

  test("a change that touches no harness file passes", () => {
    const { dir, git } = scratch();
    git("checkout", "-qb", "improve/docs");
    fs.writeFileSync(path.join(dir, "README.md"), "docs\n");
    git("commit", "-qam", "docs");
    const r = check(dir, "--branch", "improve/docs");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/No harness change/);
  });
});
