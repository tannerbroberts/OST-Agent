/**
 * The harness gate's settings — every number the gate decides with, in one
 * committed file (`eval/harness-gate.json`), so a change to a threshold is a
 * diff a reader can see rather than an edit buried in code.
 *
 * **What the gate is for.** OST-Agent is about to learn from telemetry: runs of
 * the agent on other projects produce records, and workers read those records to
 * propose changes to the harness — the skill, the commands, the ruleset, the loop
 * code. A change tuned on the same runs it is then scored on will look better
 * whether or not it is; a change scored on one run of each side will look better
 * or worse by run-to-run noise alone. The gate refuses both: it scores a harness
 * change only on a held-out split of tasks that improvement work never sees, it
 * measures how much the unchanged harness varies from run to run, and it lets a
 * change through only when the improvement clears that noise floor AND a paired
 * significance test at the stated level.
 *
 * **Why the defaults are what they are** is written beside each field below and
 * in `docs/reference/harness-gate.md`. They were set before any score existed,
 * which is the property that makes a pass meaningful: a threshold picked after
 * seeing the data is a threshold fitted to it.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Where the gate's settings live, relative to the repository root. */
export const HARNESS_GATE_CONFIG_PATH = "eval/harness-gate.json";

const GlobList = z.array(z.string().min(1)).min(1);

export const HarnessGateConfigSchema = z
  .object({
    schema: z.literal(1),
    /**
     * Files whose content IS the harness. Their content hash is the harness
     * version, so a version cannot be bumped or forgotten by hand: changing any
     * of these files changes it, and changing nothing else does.
     */
    harnessPaths: GlobList,
    /** Harness-matching paths that are derived from others and so are not hashed. */
    harnessExclude: z.array(z.string().min(1)).default([]),
    /**
     * Files that define the gate itself. A pull request that changes the harness
     * may not also change these — otherwise a change could move the goalposts in
     * the same diff it is being judged by.
     */
    guardedPaths: GlobList,
    /** The score ledger, append-only, relative to the repository root. */
    ledger: z.string().min(1),
    split: z.object({
      /**
       * Mixed into the hash that assigns a group to a split. Fixed forever: a new
       * salt reshuffles every group, and a group moved from dev into held-out is a
       * group improvement work has already seen.
       */
      salt: z.string().min(1),
      /** Share of groups held out, 1–90. */
      heldOutPercent: z.number().gt(0).lt(91),
    }),
    metric: z.object({
      name: z.string().min(1),
      higherIsBetter: z.boolean(),
    }),
    repeats: z.object({
      /** Runs of the baseline harness per held-out task; these also measure the noise floor. */
      baselinePerTask: z.number().int().min(2),
      /** Runs of the candidate harness per held-out task. */
      candidatePerTask: z.number().int().min(1),
    }),
    minimums: z.object({
      /** Paired held-out tasks below which no verdict is given at all. */
      heldOutTasks: z.number().int().min(1),
      /** Distinct held-out groups those tasks must come from. */
      heldOutGroups: z.number().int().min(1),
    }),
    noiseFloor: z.object({
      /**
       * The mean improvement must exceed `multiplier` × the standard deviation a
       * single task's delta shows when both sides are the SAME harness.
       */
      multiplier: z.number().min(0),
    }),
    test: z.object({
      name: z.literal("paired-sign-flip"),
      alpha: z.number().gt(0).lt(0.5),
      /** Above this many tasks the sign-flip distribution is sampled, seeded, instead of enumerated. */
      exactUpTo: z.number().int().min(1).max(24),
      monteCarloDraws: z.number().int().min(1000),
      seed: z.number().int(),
    }),
    power: z.object({ target: z.number().gt(0).lt(1) }),
    enforce: z.object({
      /**
       * `telemetry-driven`: block only changes marked as telemetry-driven, report on the rest.
       * `all`: block every harness change.
       * `report-only`: never block.
       */
      mode: z.enum(["telemetry-driven", "all", "report-only"]),
      branchPrefixes: z.array(z.string()),
      labels: z.array(z.string()),
      trailer: z.string().min(1),
    }),
  })
  .strict();

export type HarnessGateConfig = z.infer<typeof HarnessGateConfigSchema>;

/** Parse and validate config text. Throws with every problem named. */
export function parseHarnessGateConfig(text: string): HarnessGateConfig {
  const raw = JSON.parse(text) as Record<string, unknown>;
  // `$comment` keys are prose for the reader; strip them at every level.
  const stripped = JSON.parse(JSON.stringify(raw, (k, v) => (k === "$comment" ? undefined : v)));
  const parsed = HarnessGateConfigSchema.safeParse(stripped);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`harness gate config is invalid:\n  ${problems.join("\n  ")}`);
  }
  return parsed.data;
}

export function loadHarnessGateConfig(repoRoot: string): HarnessGateConfig {
  return parseHarnessGateConfig(fs.readFileSync(path.join(repoRoot, HARNESS_GATE_CONFIG_PATH), "utf8"));
}

/**
 * Glob match for the patterns the config uses: `**` crosses directories, `*`
 * stays within one segment, everything else is literal. Small on purpose — the
 * config's patterns are the only input, and a matcher with fewer features has
 * fewer ways to match something nobody meant.
 */
export function matchesGlob(file: string, pattern: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      // `**/` matches zero or more whole directories; a trailing `**` matches anything.
      if (pattern[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") {
      re += "[^/]*";
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`).test(file);
}

export function matchesAny(file: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchesGlob(file, p));
}

/** Is this repository path part of the harness? */
export function isHarnessPath(file: string, config: HarnessGateConfig): boolean {
  return matchesAny(file, config.harnessPaths) && !matchesAny(file, config.harnessExclude);
}
