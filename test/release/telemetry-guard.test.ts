/**
 * An improvement pass cannot ship a change to how telemetry is kept or scored.
 *
 * Driven through an injected runner, like `ship-repo.test.ts`, so what is pinned
 * is the decision and its place in the sequence: the guard refuses before any
 * gate runs, it reads the protected list from the merge target as well as the
 * branch, and a branch cannot shorten that list by editing its own copy.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ship } from "../../src/release/ship-repo.js";
import type { Runner } from "../../src/release/ship.js";
import {
  branchTelemetryGuardRefusals,
  BUILTIN_PROTECTED,
  GUARD_FILE,
  isProtected,
  parseGuard,
} from "../../src/release/telemetry-guard.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => fs.readFileSync(path.join(repoRoot, p), "utf8");

type Answer = { status: number | null; output: string };

const CLEAN: Record<string, Answer> = {
  "git rev-parse --abbrev-ref HEAD": { status: 0, output: "feature\n" },
  "git status --porcelain": { status: 0, output: "" },
  "git rev-list --left-right --count origin/main...HEAD": { status: 0, output: "0\t2\n" },
  "git fetch origin main": { status: 0, output: "" },
  "git rev-list --count HEAD..origin/main": { status: 0, output: "0\n" },
  "git diff --name-only origin/main HEAD": { status: 0, output: "src/eval/rollup.ts\n" },
};

function harness(overrides: Record<string, Answer> = {}) {
  const answers = { ...CLEAN, ...overrides };
  const calls: string[] = [];
  const run: Runner = (argv) => {
    const key = argv.join(" ");
    calls.push(key);
    return answers[key] ?? { status: 0, output: "" };
  };
  return { run, calls };
}

const guardJson = (paths: string[]) => ({ status: 0, output: JSON.stringify({ protected: paths }) });

describe("the refusal", () => {
  test("a branch that leaves protected paths alone is not refused", () => {
    const { run } = harness();
    expect(branchTelemetryGuardRefusals("/repo", "main", run)).toEqual([]);
  });

  test("a branch that changes the sealing code is refused, and no gate runs", () => {
    const { run, calls } = harness({
      "git diff --name-only origin/main HEAD": { status: 0, output: "src/eval/rollup.ts\nsrc/telemetry/sealed-log.ts\n" },
    });
    const outcome = ship({ repo: "/repo", run });
    expect(outcome.shipped).toBe(false);
    expect(outcome.refusals).toHaveLength(1);
    expect(outcome.refusals[0]).toContain("src/telemetry/sealed-log.ts");
    expect(outcome.summary).toContain("telemetry-guard.json");
    expect(calls).not.toContain("npx tsc --noEmit");
    expect(calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
  });

  test("a scorer named on the merge target's list is refused", () => {
    const { run } = harness({
      [`git show origin/main:${GUARD_FILE}`]: guardJson(["src/eval/instance-scores/"]),
      "git diff --name-only origin/main HEAD": { status: 0, output: "src/eval/instance-scores/rollup.ts\n" },
    });
    const refusals = branchTelemetryGuardRefusals("/repo", "main", run);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain("falls under src/eval/instance-scores/");
  });

  test("removing a path from the branch's own copy does not unprotect it", () => {
    // The branch deletes the scorer from its list in the same change that edits
    // the scorer. The merge target still names it.
    const { run } = harness({
      [`git show origin/main:${GUARD_FILE}`]: guardJson(["src/eval/instance-scores.ts"]),
      [`git show HEAD:${GUARD_FILE}`]: guardJson([]),
      "git diff --name-only origin/main HEAD": { status: 0, output: "src/eval/instance-scores.ts\n" },
    });
    expect(branchTelemetryGuardRefusals("/repo", "main", run)).toHaveLength(1);
  });

  test("a guard file the branch broke refuses rather than reading as empty", () => {
    const { run } = harness({ [`git show HEAD:${GUARD_FILE}`]: { status: 0, output: "{ not json" } });
    expect(branchTelemetryGuardRefusals("/repo", "main", run)[0]).toContain("could not be read");
  });

  test("a diff that will not read refuses", () => {
    const { run } = harness({ "git diff --name-only origin/main HEAD": { status: 128, output: "fatal" } });
    expect(branchTelemetryGuardRefusals("/repo", "main", run)[0]).toContain("could not read what this branch changed");
  });

  test("the built-in list applies even when no guard file exists anywhere", () => {
    const { run } = harness({
      [`git show origin/main:${GUARD_FILE}`]: { status: 128, output: "fatal: path not in tree" },
      [`git show HEAD:${GUARD_FILE}`]: { status: 128, output: "fatal: path not in tree" },
      "git diff --name-only origin/main HEAD": { status: 0, output: "examples/automation/build-pass.sh\n" },
    });
    expect(branchTelemetryGuardRefusals("/repo", "main", run)).toHaveLength(1);
  });
});

describe("the list", () => {
  test("exact paths and directory prefixes", () => {
    expect(isProtected("a/b.ts", ["a/b.ts"])).toBe("a/b.ts");
    expect(isProtected("a/b.ts", ["a/"])).toBe("a/");
    expect(isProtected("a/bc.ts", ["a/b"])).toBeUndefined();
  });

  test("absolute or escaping paths are refused at parse", () => {
    expect(() => parseGuard(JSON.stringify({ protected: ["/etc/passwd"] }))).toThrow(/relative/);
    expect(() => parseGuard(JSON.stringify({ protected: ["../x"] }))).toThrow(/relative/);
    expect(() => parseGuard(JSON.stringify({ protected: "x" }))).toThrow(/list/);
  });

  test("the committed guard file parses and names everything the built-in list does", () => {
    const declared = parseGuard(read(GUARD_FILE));
    for (const p of BUILTIN_PROTECTED) expect(declared.protected).toContain(p);
  });

  test("every protected path that is a file exists, so the list is not guarding nothing", () => {
    for (const p of parseGuard(read(GUARD_FILE)).protected) {
      expect(fs.existsSync(path.join(repoRoot, p)), p).toBe(true);
    }
  });

  test("ship consults the guard before it selects or runs a gate", () => {
    const source = read("src/release/ship-repo.ts");
    const consulted = source.indexOf("const guarded = branchTelemetryGuardRefusals");
    const selected = source.indexOf('run(["git", "diff", "--name-only"');
    const gated = source.indexOf("runGates([gate]");
    expect(consulted).toBeGreaterThan(-1);
    expect(consulted).toBeLessThan(selected);
    expect(consulted).toBeLessThan(gated);
  });
});

describe("the build pass wires it up", () => {
  const script = read("examples/automation/build-pass.sh");

  test("ships with a copy of the CLI taken before the worker ran, checked by hash", () => {
    expect(script).toMatch(/TRUSTED_CLI_SHA=/);
    const copied = script.indexOf('copyFileSync(process.argv[1], process.argv[2])\' "$CLI" "$TRUSTED_CLI"');
    const worker = script.indexOf('claude -p "$(cat "$PROMPT_FILE")"');
    const shipped = script.indexOf('node "$TRUSTED_CLI" ship --repo "$OST_AGENT_DIR"');
    expect(copied).toBeGreaterThan(-1);
    expect(copied).toBeLessThan(worker);
    expect(shipped).toBeGreaterThan(worker);
  });

  test("snapshots declared telemetry roots before the worker and compares after", () => {
    const snap = script.indexOf("telemetry snapshot");
    const worker = script.indexOf('claude -p "$(cat "$PROMPT_FILE")"');
    // The compare lives in a function defined up front; what matters is that it
    // is CALLED after the worker and before the ship.
    const compare = script.indexOf('TELEMETRY_GUARD="$(telemetry_guard)"');
    expect(snap).toBeGreaterThan(-1);
    expect(snap).toBeLessThan(worker);
    expect(compare).toBeGreaterThan(worker);
  });

  test("denies the worker Edit on each declared telemetry root", () => {
    expect(script).toContain('Edit(/${root}/**)');
    expect(script).toContain('DENIED="${DENIED}${TELEMETRY_DENY}"');
    expect(script).toContain('SPEC_DENIED="${SPEC_DENIED}${TELEMETRY_DENY}"');
  });
});
