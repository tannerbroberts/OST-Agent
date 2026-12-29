/**
 * Coverage is evidence-agnostic: a solution is covered when one of its tests
 * says how it will be answered — a command, a person, or a recorded verdict —
 * and NOT only when a test carries a spec file.
 *
 * The defect this pins came from running the plugin on a goal that is not about
 * code (2026-12-28, "More parents of kindergarteners find and use the app"): a
 * solution whose test was an interview, flagged humans-required and even given
 * a recorded `supported` result, stayed in `solutionsMissingInstruments`, so
 * `done` could never be true and `/ost-pass` looped until "nothing changed" on
 * every non-software tree.
 *
 * The code path is held too: a prose-only test still leaves its solution
 * uncovered, and an instrumented test still covers it, exactly as before.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { initVault } from "../../src/runner/init.js";
import { buildPassContext } from "../../src/runner/context.js";
import { computeNextWork } from "../../src/mcp/next-work.js";
import { solutionsMissingInstruments, testNamesItsAnswer } from "../../src/eval/buildable.js";
import { recordResult } from "../../src/ost/results.js";
import type { Vault } from "../../src/ost/vault.js";

const OUTCOME = "More parents of kindergarteners find and use the app";
const NEED = "Parents can't find a homework app their child will actually use";

let dir: string;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-agnostic-coverage-"));
  await initVault(dir, OUTCOME, OUTCOME);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One solution with one assumption and one test, the test shaped by `test`. */
function branch(
  v: Vault,
  solution: string,
  test: { title: string; lane?: "humans-required" | "compute-only"; instrument?: string },
): void {
  v.createNode({ title: solution, layer: "Solution", evidence: "assertion", body: `${solution}.`, tags: [], links: [] });
  v.linkNodes(NEED, solution);
  const assumption = `Parents would act on ${solution.toLowerCase()}`;
  v.createNode({ title: assumption, layer: "Assumption", evidence: "assertion", body: "A belief.", tags: [], links: [] });
  v.linkNodes(solution, assumption);
  v.createNode({
    title: test.title,
    layer: "AssumptionTest",
    evidence: "assertion",
    lane: test.lane,
    instrument: test.instrument,
    threshold: "at least 6 of 10 parents say yes",
    body: "A test.",
    tags: [],
    links: [],
  });
  v.linkNodes(assumption, test.title);
}

function seed(): Vault {
  const v = buildPassContext(dir).vault;
  v.createNode({ title: NEED, layer: "Opportunity", evidence: "assertion", body: "A need.", tags: [], links: [] });
  v.linkNodes(OUTCOME, NEED);
  branch(v, "List the app where teachers already share resources", {
    title: "Interview ten parents about where they look",
    lane: "humans-required",
  });
  branch(v, "Add a share-with-a-friend button", {
    title: "A smoke-test link gets 20 clicks in a week",
    lane: "humans-required",
  });
  branch(v, "Rename the app around sight words", { title: "Parents recognise the new name" });
  return v;
}

describe("a solution is covered by any test that says how it will be answered", () => {
  test("a humans-required test covers its solution; a prose-only test still does not", () => {
    const v = seed();
    const missing = solutionsMissingInstruments(v.readTree());
    expect(missing).not.toContain("List the app where teachers already share resources");
    expect(missing).not.toContain("Add a share-with-a-friend button");
    expect(missing).toEqual(["Rename the app around sight words"]);
  });

  test("a recorded verdict covers its solution, whatever kind of evidence produced it", () => {
    const v = seed();
    recordResult(dir, {
      test: "Parents recognise the new name",
      verdict: "supported", reading: "as recorded", cites: ["the run's notes"],
      note: "8 of 10 parents at pickup knew what it was for",
      by: "Tanner",
      uncovered: "parents outside one school",
    });
    expect(solutionsMissingInstruments(v.readTree())).toEqual([]);
  });

  test("an instrument still covers its solution, so the code path is unchanged", () => {
    const v = buildPassContext(dir).vault;
    v.createNode({
      title: "A spec-backed test",
      layer: "AssumptionTest",
      evidence: "assertion",
      instrument: "npx vitest run test/share/button.test.ts",
      body: "x",
      tags: [],
      links: [],
    });
    const node = v.readTree().find((n) => n.title === "A spec-backed test")!;
    expect(testNamesItsAnswer(node)).toBe(true);
  });

  test("a non-code tree can reach done once every test says how it will be answered", () => {
    const v = seed();
    const before = computeNextWork(v, dir, 3, () => new Date("2026-12-28T00:00:00Z"));
    expect(before.solutionsMissingInstruments).toEqual(["Rename the app around sight words"]);
    expect(before.done).toBe(false);

    // The pass's legitimate move for a question only people can answer.
    v.setLane("Parents recognise the new name", "humans-required");
    const after = computeNextWork(v, dir, 3, () => new Date("2026-12-28T00:00:00Z"));
    expect(after.solutionsMissingInstruments).toEqual([]);
    // The three people-tests wait for a person; that never blocked done.
    expect(after.assumptionWork.needsHumans.length).toBe(3);
    expect(after.done, after.summary).toBe(true);
  });
});
