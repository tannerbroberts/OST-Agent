/**
 * The verdict: may this harness change merge?
 *
 * A change passes only when, on held-out tasks scored for both the baseline
 * harness and the candidate,
 *
 * 1. there are enough paired tasks, from enough distinct groups, each run the
 *    configured number of times on both sides;
 * 2. the mean improvement exceeds the **noise floor** — the spread one task's
 *    difference shows when both sides are the same harness, measured from the
 *    baseline's own repeat runs; and
 * 3. a one-sided paired sign-flip test puts the improvement at p ≤ alpha.
 *
 * Anything short of all three is a fail, and "not enough data" is a fail too:
 * a gate that passes whatever it cannot measure is a gate in name only.
 *
 * Dev-split records are counted and reported, never used: they are the records
 * improvement work was allowed to see, so a candidate's score on them says how
 * well it fits what it was tuned on.
 */
import type { HarnessGateConfig } from "./config.js";
import type { ScoreRecord } from "./ledger.js";
import { isHeldOut } from "./split.js";
import { mean, minimumDetectableEffect, pooledWithinSd, sampleSd, signFlipTest, tasksNeeded, type SignFlipResult } from "./stats.js";

export type VerdictStatus = "no-harness-change" | "insufficient-data" | "below-noise-floor" | "not-significant" | "pass";

export interface TaskPair {
  readonly group: string;
  readonly task: string;
  readonly baselineRuns: number;
  readonly candidateRuns: number;
  readonly baselineMean: number;
  readonly candidateMean: number;
  /** Candidate minus baseline, sign-adjusted so positive is better. */
  readonly diff: number;
}

export interface HarnessVerdict {
  readonly status: VerdictStatus;
  readonly passed: boolean;
  readonly baseline: string;
  readonly candidate: string;
  readonly metric: string;
  readonly reasons: readonly string[];
  readonly pairs: readonly TaskPair[];
  readonly heldOutGroups: readonly string[];
  /** Pooled run-to-run SD of the baseline on held-out tasks, and its degrees of freedom. */
  readonly runSd: number;
  readonly runSdDf: number;
  /** The smallest mean improvement the gate will credit. */
  readonly noiseFloor: number;
  readonly meanDiff: number;
  readonly test: SignFlipResult | null;
  readonly power: {
    /** SD of the per-task differences, when there are at least two. */
    readonly sdDiff: number;
    /** Smallest true improvement the current task count detects at the target power. */
    readonly minimumDetectableEffect: number;
    /** Paired tasks needed to detect an improvement twice the noise floor at the target power. */
    readonly tasksNeededForTwiceFloor: number;
  };
  /** Records ignored because their group is on the dev split. */
  readonly devRecordsIgnored: number;
}

const key = (r: { group: string; task: string }) => `${r.group}\u0000${r.task}`;

export function evaluateHarnessChange(input: {
  config: HarnessGateConfig;
  records: readonly ScoreRecord[];
  baseline: string;
  candidate: string;
}): HarnessVerdict {
  const { config, baseline, candidate } = input;
  const metric = config.metric.name;
  const sign = config.metric.higherIsBetter ? 1 : -1;
  const records = input.records.filter((r) => r.metric === metric);
  const heldOut = records.filter((r) => isHeldOut(r.group, config));
  const devRecordsIgnored = records.length - heldOut.length;

  const empty = {
    baseline,
    candidate,
    metric,
    pairs: [] as TaskPair[],
    heldOutGroups: [] as string[],
    runSd: NaN,
    runSdDf: 0,
    noiseFloor: NaN,
    meanDiff: NaN,
    test: null,
    power: { sdDiff: NaN, minimumDetectableEffect: Infinity, tasksNeededForTwiceFloor: Infinity },
    devRecordsIgnored,
  };

  if (baseline === candidate) {
    return { ...empty, status: "no-harness-change", passed: true, reasons: ["the harness files are identical on both sides"] };
  }

  const runsBy = (version: string) => {
    const m = new Map<string, { group: string; task: string; scores: number[] }>();
    for (const r of heldOut) {
      if (r.harness !== version) continue;
      const k = key(r);
      const slot = m.get(k) ?? { group: r.group, task: r.task, scores: [] };
      slot.scores.push(r.score);
      m.set(k, slot);
    }
    return m;
  };
  const base = runsBy(baseline);
  const cand = runsBy(candidate);

  // Noise floor: the baseline's own repeat runs, every held-out task that has them.
  const { sd: runSd, df: runSdDf } = pooledWithinSd([...base.values()].map((v) => v.scores));
  const { baselinePerTask: rb, candidatePerTask: rc } = config.repeats;
  const noiseFloor = config.noiseFloor.multiplier * runSd * Math.sqrt(1 / rb + 1 / rc);

  const pairs: TaskPair[] = [];
  for (const [k, b] of base) {
    const c = cand.get(k);
    if (!c || b.scores.length < rb || c.scores.length < rc) continue;
    const bm = mean(b.scores);
    const cm = mean(c.scores);
    pairs.push({ group: b.group, task: b.task, baselineRuns: b.scores.length, candidateRuns: c.scores.length, baselineMean: bm, candidateMean: cm, diff: sign * (cm - bm) });
  }
  pairs.sort((x, y) => (key(x) < key(y) ? -1 : 1));
  const heldOutGroups = [...new Set(pairs.map((p) => p.group))].sort();
  const diffs = pairs.map((p) => p.diff);
  const meanDiff = mean(diffs);
  const sdDiff = sampleSd(diffs);
  const { alpha } = config.test;
  const target = config.power.target;
  const power = {
    sdDiff,
    minimumDetectableEffect: minimumDetectableEffect(pairs.length, sdDiff, alpha, target),
    tasksNeededForTwiceFloor: tasksNeeded(2 * noiseFloor, Number.isNaN(sdDiff) ? runSd * Math.sqrt(1 / rb + 1 / rc) : sdDiff, alpha, target),
  };

  const shortfalls: string[] = [];
  const baseTasks = [...base.values()];
  if (baseTasks.length === 0) shortfalls.push(`no held-out runs of the baseline harness ${baseline} on metric "${metric}"`);
  if (cand.size === 0) shortfalls.push(`no held-out runs of the candidate harness ${candidate} on metric "${metric}"`);
  if (Number.isNaN(runSd)) shortfalls.push(`no held-out task has two or more baseline runs, so the noise floor cannot be measured`);
  if (pairs.length < config.minimums.heldOutTasks) {
    shortfalls.push(
      `${pairs.length} held-out task(s) have at least ${rb} baseline and ${rc} candidate run(s); the gate needs ${config.minimums.heldOutTasks}`,
    );
  }
  if (heldOutGroups.length < config.minimums.heldOutGroups) {
    shortfalls.push(`those tasks come from ${heldOutGroups.length} held-out group(s); the gate needs ${config.minimums.heldOutGroups}`);
  }
  if (shortfalls.length > 0) {
    return { ...empty, status: "insufficient-data", passed: false, reasons: shortfalls, pairs, heldOutGroups, runSd, runSdDf, noiseFloor, meanDiff, power };
  }

  const test = signFlipTest(diffs, { exactUpTo: config.test.exactUpTo, draws: config.test.monteCarloDraws, seed: config.test.seed });
  const reasons: string[] = [];
  const clearsFloor = meanDiff > noiseFloor;
  const significant = test.p <= alpha;
  reasons.push(
    `mean improvement ${fmt(meanDiff)} ${clearsFloor ? "exceeds" : "does not exceed"} the noise floor ${fmt(noiseFloor)} (${config.noiseFloor.multiplier} × run SD ${fmt(runSd)} × √(1/${rb} + 1/${rc}))`,
  );
  reasons.push(`paired sign-flip test over ${pairs.length} held-out task(s): p = ${fmt(test.p)} ${significant ? "≤" : ">"} alpha ${alpha}`);
  const status: VerdictStatus = !clearsFloor ? "below-noise-floor" : !significant ? "not-significant" : "pass";
  return { ...empty, status, passed: status === "pass", reasons, pairs, heldOutGroups, runSd, runSdDf, noiseFloor, meanDiff, test, power };
}

function fmt(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  return Math.abs(x) >= 0.001 || x === 0 ? x.toFixed(4) : x.toExponential(2);
}

const HEADLINE: Record<VerdictStatus, string> = {
  "no-harness-change": "No harness change — nothing to gate.",
  "insufficient-data": "Not enough held-out scores to judge this harness change.",
  "below-noise-floor": "The improvement is inside run-to-run noise.",
  "not-significant": "The improvement clears the noise floor but is not statistically significant.",
  pass: "The candidate beats the baseline on unseen tasks, beyond the noise floor and at the stated significance level.",
};

/** A markdown report, for a CI job summary or a terminal. */
export function renderVerdict(v: HarnessVerdict, opts: { enforced: boolean; why: string }): string {
  const lines: string[] = [];
  const outcome = v.passed ? "PASS" : opts.enforced ? "BLOCKED" : "FAIL (report only)";
  lines.push(`## Harness gate: ${outcome}`, "", HEADLINE[v.status], "");
  lines.push(`- Baseline harness: \`${v.baseline}\``, `- Candidate harness: \`${v.candidate}\``, `- Metric: \`${v.metric}\``, `- Enforcement: ${opts.why}`);
  if (v.status !== "no-harness-change") {
    lines.push(`- Held-out groups with paired tasks: ${v.heldOutGroups.length ? v.heldOutGroups.join(", ") : "none"}`);
    lines.push(`- Dev-split records ignored: ${v.devRecordsIgnored}`);
    lines.push(`- Run-to-run SD (baseline, held-out): ${fmt(v.runSd)} on ${v.runSdDf} df; noise floor ${fmt(v.noiseFloor)}`);
    lines.push(
      `- Power: smallest improvement detectable at the target power with ${v.pairs.length} task(s): ${fmt(v.power.minimumDetectableEffect)}; tasks needed to detect twice the noise floor: ${v.power.tasksNeededForTwiceFloor}`,
    );
  }
  lines.push("", ...v.reasons.map((r) => `- ${r}`));
  if (v.pairs.length > 0) {
    lines.push("", "| group | task | baseline (runs) | candidate (runs) | diff |", "|---|---|---|---|---|");
    for (const p of v.pairs) {
      lines.push(`| ${p.group} | ${p.task} | ${fmt(p.baselineMean)} (${p.baselineRuns}) | ${fmt(p.candidateMean)} (${p.candidateRuns}) | ${fmt(p.diff)} |`);
    }
  }
  return lines.join("\n");
}

export interface LedgerInventory {
  readonly groups: readonly { readonly group: string; readonly split: "heldout" | "dev"; readonly tasks: number; readonly runs: number }[];
  readonly byHarness: readonly { readonly harness: string; readonly heldOutRuns: number; readonly devRuns: number }[];
}

/** What the ledger holds, by group and by harness version, for the `status` command. */
export function inventory(records: readonly ScoreRecord[], config: HarnessGateConfig): LedgerInventory {
  const groups = new Map<string, { tasks: Set<string>; runs: number }>();
  const harness = new Map<string, { heldOutRuns: number; devRuns: number }>();
  for (const r of records) {
    if (r.metric !== config.metric.name) continue;
    const g = groups.get(r.group) ?? { tasks: new Set<string>(), runs: 0 };
    g.tasks.add(r.task);
    g.runs++;
    groups.set(r.group, g);
    const h = harness.get(r.harness) ?? { heldOutRuns: 0, devRuns: 0 };
    if (isHeldOut(r.group, config)) h.heldOutRuns++;
    else h.devRuns++;
    harness.set(r.harness, h);
  }
  return {
    groups: [...groups.entries()]
      .map(([group, g]) => ({ group, split: isHeldOut(group, config) ? ("heldout" as const) : ("dev" as const), tasks: g.tasks.size, runs: g.runs }))
      .sort((a, b) => (a.group < b.group ? -1 : 1)),
    byHarness: [...harness.entries()].map(([h, c]) => ({ harness: h, ...c })).sort((a, b) => (a.harness < b.harness ? -1 : 1)),
  };
}
