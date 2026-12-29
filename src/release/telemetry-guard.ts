/**
 * An improvement pass may not ship a change to how telemetry is kept or scored.
 *
 * **Why this is a ship refusal and not a permission.** The build pass grants its
 * worker `Bash,Read,Edit,Write` against this repository, so it can type anything
 * into any file — including the code that seals telemetry, the code that judges
 * whether telemetry was tampered with, and the code that scores what other OST
 * instances recorded. What it cannot do is *merge*: `ost-agent ship` is the single
 * funnel an unattended change passes through on its way to `main`, the same reason
 * {@link ./gate-coverage.ts} lives there. So the capability removed here is "ship a
 * change to the measurement", which is the one that lets a pass move a score
 * without moving the product.
 *
 * **Where the list comes from, and why the branch cannot shorten it.** The protected
 * paths are the union of three sources: {@link BUILTIN_PROTECTED} (compiled into the
 * CLI that is doing the shipping), `telemetry-guard.json` as it stands on the merge
 * target, and `telemetry-guard.json` as it stands on the branch. A branch can add a
 * path — tightening needs no protection — but removing one from its own copy changes
 * nothing, because the merge target's copy still names it. The build pass runs a copy
 * of the CLI taken before its worker started (`examples/automation/build-pass.sh`),
 * so the built-in list is the one `main` had, not one the worker rebuilt.
 *
 * **What a refusal asks for.** The change is not discarded. It stays on its branch,
 * and the report says to open it as a pull request a person merges. Scoring code
 * that only a human may change is the point, not a side effect.
 *
 * **What this does not cover.** Pull requests merged by hand or by an agent calling
 * `gh pr merge` directly never pass through `ship`. Only GitHub's own branch
 * protection (a required code-owner review on these paths) can hold those, and
 * turning that on is the repository owner's decision.
 */
import type { Runner } from "./ship.js";

/** The committed list of protected paths, at the repository root. */
export const GUARD_FILE = "telemetry-guard.json";

/**
 * Paths no unattended pass may ship a change to, whatever the guard file says.
 *
 * The guard's own machinery, so the list cannot be emptied by editing the code that
 * reads it, and the merge funnel and build harness, which decide whether the guard
 * runs at all.
 */
export const BUILTIN_PROTECTED: readonly string[] = [
  GUARD_FILE,
  "src/release/telemetry-guard.ts",
  "src/telemetry/sealed-log.ts",
  "src/release/ship-repo.ts",
  "examples/automation/build-pass.sh",
  "test/release/telemetry-guard.test.ts",
  "test/telemetry/sealed-log.test.ts",
];

/** The shape of `telemetry-guard.json`. */
export interface GuardDeclaration {
  /** Repository-relative paths. A path ending in `/` protects everything under it. */
  protected: string[];
}

/**
 * Parse a guard file. Throws on anything that is not a list of relative path strings,
 * because a guard that silently reads as empty protects nothing.
 */
export function parseGuard(text: string): GuardDeclaration {
  const parsed = JSON.parse(text) as Partial<GuardDeclaration>;
  if (!Array.isArray(parsed.protected) || !parsed.protected.every((p) => typeof p === "string" && p.length > 0)) {
    throw new Error(`${GUARD_FILE}: "protected" must be a list of non-empty path strings`);
  }
  for (const p of parsed.protected) {
    if (p.startsWith("/") || p.split("/").includes("..")) {
      throw new Error(`${GUARD_FILE}: "${p}" must be relative to the repository root and stay inside it`);
    }
  }
  return { protected: parsed.protected };
}

/** Does `file` fall under `pattern`? Exact path, or anything below a pattern ending in `/`. */
export function isProtected(file: string, patterns: readonly string[]): string | undefined {
  return patterns.find((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));
}

/**
 * The guard file at `rev`, or undefined when that revision has none.
 *
 * A file that exists and does not parse is a refusal, not an absence: returning
 * undefined there would let a branch disable the guard by breaking the JSON.
 */
function guardAt(repo: string, rev: string, run: Runner): GuardDeclaration | undefined {
  const shown = run(["git", "show", `${rev}:${GUARD_FILE}`], repo);
  // An empty file declares nothing, and costs the branch nothing either: the
  // merge target's copy and the built-in list still apply whatever HEAD holds.
  if (shown.status !== 0 || shown.output.trim().length === 0) return undefined;
  return parseGuard(shown.output);
}

/** Which paths are protected for a branch about to merge into `defaultBranch`. */
export function protectedPaths(repo: string, defaultBranch: string, run: Runner): string[] {
  const base = guardAt(repo, `origin/${defaultBranch}`, run);
  const head = guardAt(repo, "HEAD", run);
  return [...new Set([...BUILTIN_PROTECTED, ...(base?.protected ?? []), ...(head?.protected ?? [])])];
}

/**
 * Refusals for a branch that changes a protected path, one per path.
 *
 * A diff that will not read refuses too: "could not tell what changed" is not
 * "changed nothing protected".
 */
export function branchTelemetryGuardRefusals(repo: string, defaultBranch: string, run: Runner): string[] {
  let patterns: string[];
  try {
    patterns = protectedPaths(repo, defaultBranch, run);
  } catch (e) {
    return [`refusing to ship: the telemetry guard could not be read — ${(e as Error).message}`];
  }
  // Two-dot, against the merge target itself: `ship` has already merged
  // origin/<default> into the branch, so this is exactly what landing it changes.
  const diff = run(["git", "diff", "--name-only", `origin/${defaultBranch}`, "HEAD"], repo);
  if (diff.status !== 0) {
    return [
      `refusing to ship: could not read what this branch changed (git diff exited ${diff.status ?? "without running"}), ` +
        "so it cannot be shown to leave telemetry and its scoring alone.",
    ];
  }
  const changed = diff.output.split("\n").map((l) => l.trim()).filter(Boolean);
  const hits = changed
    .map((file) => ({ file, pattern: isProtected(file, patterns) }))
    .filter((h): h is { file: string; pattern: string } => h.pattern !== undefined);
  return hits.map(
    ({ file, pattern }) =>
      `refusing to ship: this branch changes ${file}, which ${pattern === file ? "is" : `falls under ${pattern}, which is`} ` +
      `protected by ${GUARD_FILE}. Telemetry storage and scoring may only change through a pull request a person ` +
      "merges, so an improvement pass cannot move a score by changing how it is kept or computed. The branch is left as it is.",
  );
}
