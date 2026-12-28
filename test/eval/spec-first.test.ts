/**
 * The build deadlock, and the step that ends it.
 *
 * From 2026-09-07 to 2026-12-28 the build loop shipped nothing. Discovery is
 * told to name a spec that does not exist yet, so its tests were observed
 * `no-spec`; a `no-spec` line is deliberately not a red, so no permit was ever
 * minted; and the builder only ever starts on a red permit. Nobody was allowed to
 * write the missing file, and every hour the loop reported that it had built
 * nothing.
 *
 * Pinned here: which solutions the loop's spec-first step may take
 * (`specFirstCandidates`), and the lifecycle that step relies on — the spec is
 * written, observed red by `verify`, and only then does the ordinary permit
 * clear. The `no-spec` rule itself is untouched and is asserted again, because
 * the fix must not get there by loosening it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { initVault } from "../../src/runner/init.js";
import { buildPassContext } from "../../src/runner/context.js";
import { observedNoSpec, verifyInstrument } from "../../src/ost/instrument.js";
import { buildPermit, buildableSolutions, specFirstCandidates } from "../../src/eval/buildable.js";
import type { OstNode } from "../../src/ost/node.js";

const OUTCOME = "Retention";
const OPP = "Users churn after week one";
let dir: string;
let repo: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-spec-first-"));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "ost-spec-first-repo-"));
  await initVault(dir, "Reach ten thousand daily active users", OUTCOME);
  const v = vault();
  v.createNode({ title: OPP, layer: "Opportunity", evidence: "assertion", body: "x", tags: [], links: [] });
  v.linkNodes(OUTCOME, OPP);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

const vault = () => buildPassContext(dir).vault;
const tree = () => vault().readTree();

/** A solution with one instrumented test beneath it. */
function solutionWithTest(
  solution: string,
  test: string,
  spec: string,
  extra: { solution?: Partial<OstNode>; test?: Partial<OstNode> } = {},
): void {
  const v = vault();
  v.createNode({
    title: solution,
    layer: "Solution",
    evidence: "assertion",
    body: "x",
    tags: [],
    links: [],
    ...extra.solution,
  });
  v.createNode({
    title: test,
    layer: "AssumptionTest",
    evidence: "assertion",
    body: "x",
    tags: [],
    links: [],
    instrument: `npx vitest run ${spec}`,
    ...extra.test,
  });
  v.linkNodes(OPP, solution);
  v.linkNodes(solution, test);
}

/**
 * A spec file and a stand-in runner that exits with `code` — a real process, as
 * in verify-unchanged.test.ts, so `verify` classifies it the way it would a
 * real run.
 */
function writeSpec(spec: string, code: number): void {
  fs.mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(repo, spec)), { recursive: true });
  fs.writeFileSync(path.join(repo, spec), "// the spec the loop's spec-first step wrote\n", "utf8");
  const bin = path.join(repo, "node_modules", ".bin", "vitest");
  const out = code === 0 ? "1 passed" : "AssertionError: expected the checklist to exist";
  fs.writeFileSync(bin, `#!/bin/sh\necho "FAIL ${spec}"\necho "${out}"\nexit ${code}\n`, "utf8");
  fs.chmodSync(bin, 0o755);
}

describe("the deadlock, as it stood", () => {
  test("a test naming an unwritten spec is observed no-spec, and no permit is minted from it", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts");
    const outcome = verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });
    expect(outcome.run.observation).toBe("no-spec");
    expect(buildPermit(tree(), "Onboarding checklist").cleared).toBe(false);
    expect(buildableSolutions(tree())).toEqual([]);
  });
});

describe("specFirstCandidates", () => {
  test("lists a solution held up only by an unwritten spec, with the one file to write", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/onboarding/checklist.test.ts");
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });

    expect(specFirstCandidates(tree())).toEqual([
      {
        solution: "Onboarding checklist",
        test: "Checklist audit",
        instrument: "npx vitest run test/onboarding/checklist.test.ts",
        specPath: "test/onboarding/checklist.test.ts",
        firstNoSpec: "2026-12-20",
      },
    ]);
  });

  test("an instrument nobody has run yet is verify's work, not spec-first's", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts");
    expect(specFirstCandidates(tree())).toEqual([]);
  });

  test("a solution with a red already reaches the builder the ordinary way, and is not listed", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts");
    writeSpec("test/a.test.ts", 1);
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });
    expect(specFirstCandidates(tree())).toEqual([]);
    expect(buildPermit(tree(), "Onboarding checklist").cleared).toBe(true);
  });

  test("a no-spec test beside a red one does not list the solution twice", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts");
    vault().createNode({
      title: "Second audit",
      layer: "AssumptionTest",
      evidence: "assertion",
      body: "x",
      tags: [],
      links: [],
      instrument: "npx vitest run test/b.test.ts",
    });
    vault().linkNodes("Onboarding checklist", "Second audit");
    writeSpec("test/a.test.ts", 1);
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });
    verifyInstrument(dir, { test: "Second audit", repo, on: "2026-12-20" });
    expect(observedNoSpec(vault().read("Second audit"))).toBe(true);
    expect(specFirstCandidates(tree())).toEqual([]);
  });

  test("a test a human put beyond compute's reach is never handed to a model to write", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts", {
      test: { lane: "humans-required" },
    });
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });
    expect(specFirstCandidates(tree())).toEqual([]);
  });

  test("a deferred solution has nothing left to define", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts", {
      solution: { status: "deferred" },
    });
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });
    expect(specFirstCandidates(tree())).toEqual([]);
  });

  test("the test that has waited longest is written first", () => {
    solutionWithTest("Newer solution", "Newer test", "test/newer.test.ts");
    solutionWithTest("Older solution", "Older test", "test/older.test.ts");
    verifyInstrument(dir, { test: "Newer test", repo, on: "2026-12-21" });
    verifyInstrument(dir, { test: "Older test", repo, on: "2026-09-07" });
    expect(specFirstCandidates(tree()).map((c) => c.test)).toEqual(["Older test", "Newer test"]);
  });
});

describe("the spec-first lifecycle", () => {
  test("spec written and failing on an assertion: the red is recorded and the ordinary permit clears", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts");
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });
    expect(specFirstCandidates(tree())).toHaveLength(1);

    // What the loop's spec-first step does: one file, then the shell runs verify.
    writeSpec("test/a.test.ts", 1);
    const red = verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-28" });
    expect(red.run.observation).toBe("red");

    const permit = buildPermit(tree(), "Onboarding checklist");
    expect(permit.cleared).toBe(true);
    expect(permit.instrument).toBe("npx vitest run test/a.test.ts");
    expect(buildableSolutions(tree()).map((b) => b.solution)).toEqual(["Onboarding checklist"]);
    // And it has left the spec-first queue, so it is never written twice.
    expect(specFirstCandidates(tree())).toEqual([]);
  });

  test("a spec that passes on arrival is refused, mints nothing, and stays in the queue", () => {
    solutionWithTest("Onboarding checklist", "Checklist audit", "test/a.test.ts");
    verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-20" });

    writeSpec("test/a.test.ts", 0);
    expect(() => verifyInstrument(dir, { test: "Checklist audit", repo, on: "2026-12-28" })).toThrow(
      /passed on the first run/,
    );
    expect(buildPermit(tree(), "Onboarding checklist").cleared).toBe(false);
    expect(specFirstCandidates(tree()).map((c) => c.test)).toEqual(["Checklist audit"]);
  });
});
