/**
 * Backing off a major decision when minor evidence piles up beneath it.
 *
 * Asked on 2026-12-29 in the operator's words: "Is it flexible enough to
 * backtrack on a major initiative due to minor evidence that piles up in
 * children nodes?" — and then "You've gotta fix that." Before this, a Solution
 * cleared its gate on one supported test and stayed cleared however many refuted
 * or inconclusive results landed beneath it afterwards. These specs pin the fix:
 *
 * 1. Two or more contrary results anywhere beneath a node open its standing:
 *    it lands in `standingToReconsider`, `done` waits, and a Solution's gate
 *    closes — even one that had already cleared.
 * 2. Closing it takes a review that names every contrary result beneath it.
 * 3. The review remembers how many it saw, so the next contrary result reopens it.
 * 4. Dropping the node defers it, and its branch stops counting above it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { initVault } from "../../src/runner/init.js";
import { buildPassContext } from "../../src/runner/context.js";
import { buildOstTools, type ToolContext } from "../../src/security/tools.js";
import { computeNextWork } from "../../src/mcp/next-work.js";
import { gateSolution } from "../../src/eval/evidence-debt.js";
import { openStandings, readStanding, parseStandingLine, formatStandingLine } from "../../src/eval/standing.js";
import { recordResult } from "../../src/ost/results.js";
import type { Vault } from "../../src/ost/vault.js";

const OUTCOME = "More parents of kindergarteners find and use the app";
const NEED = "Parents can't find a homework app their child will use";
const SOLUTION = "Make homework a nightly game the child plays";
const BELIEF = "Children will choose the game over other screen time";
const T1 = "Watch five children pick between the game and a cartoon";
const T2 = "Count nights a child asks to play in week two";
const T3 = "Ask parents whether the game replaced a fight over homework";
const T4 = "Check whether children finish the week-three levels";
const BAR = "at least 3 of 5";

let dir: string;
let v: Vault;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-standing-"));
  await initVault(dir, OUTCOME, OUTCOME);
  v = buildPassContext(dir).vault;
  v.createNode({ title: NEED, layer: "Opportunity", evidence: "assertion", body: "A need.", tags: [], links: [] });
  v.linkNodes(OUTCOME, NEED);
  v.createNode({ title: SOLUTION, layer: "Solution", evidence: "assertion", body: "The big bet.", tags: [], links: [] });
  v.linkNodes(NEED, SOLUTION);
  v.createNode({ title: BELIEF, layer: "Assumption", evidence: "assertion", body: "A belief.", tags: [], links: [] });
  v.linkNodes(SOLUTION, BELIEF);
  for (const t of [T1, T2, T3, T4]) {
    v.createNode({
      title: t,
      layer: "AssumptionTest",
      evidence: "assertion",
      lane: "humans-required",
      threshold: BAR,
      body: "A small test.",
      tags: [],
      links: [],
    });
    v.linkNodes(BELIEF, t);
  }
  // The big bet clears on its first result, the way it would in a real vault.
  recordResult(dir, { test: T1, verdict: "supported", reading: "4 of 5", cites: ["the pickup notes"], note: "four picked the game", by: "Tanner", uncovered: "one evening" });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function tools(extra: Partial<ToolContext> = {}) {
  return buildOstTools({ vault: v, dir, remote: { enabled: false }, surface: "attended", ...extra });
}
async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const t = tools().find((x) => x.name === name)!;
  return (await (t as unknown as { run: (i: unknown) => Promise<string> }).run(input)) as string;
}
const judge = (test: string, verdict: "refuted" | "inconclusive", reading: string) =>
  call("ost_judge_test", {
    test,
    verdict,
    reading,
    reasoning: "a small result, on its own not much",
    weighed: ["INBOX:week-two.md"],
    uncovered: "one family",
  });
const open = () => openStandings(v.readTree()).map((o) => o.title).sort();

describe("minor contrary results pile up and reopen the decision above them", () => {
  test("one contrary result leaves the bet standing; two reopen it, its parents too, and close its gate", async () => {
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(true);

    await judge(T2, "inconclusive", "2 of 5");
    expect(open()).toEqual([]);
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(true);

    await judge(T3, "refuted", "1 of 5");
    expect(open()).toEqual([BELIEF, NEED, SOLUTION].sort());
    const gate = gateSolution(v.readTree(), SOLUTION);
    expect(gate.cleared).toBe(false);
    expect(gate.reason).toMatch(/ost_review_standing/);
    const work = computeNextWork(v, dir, 1);
    expect(work.standingToReconsider.sort()).toEqual([BELIEF, NEED, SOLUTION].sort());
    expect(work.done).toBe(false);
    expect(work.summary).toMatch(/piling up/);
  });

  test("a review must name every contrary result beneath the node", async () => {
    await judge(T2, "inconclusive", "2 of 5");
    await judge(T3, "refuted", "1 of 5");
    await expect(
      call("ost_review_standing", { node: SOLUTION, decision: "keep", reasoning: "one bad week", weighed: [T2] }),
    ).rejects.toThrow(new RegExp(T3));
    await expect(
      call("ost_review_standing", { node: T2, decision: "keep", reasoning: "x", weighed: [T2] }),
    ).rejects.toThrow(/Opportunity, a Solution or an Assumption/);
  });

  test("keeping it closes the question until the next contrary result lands beneath", async () => {
    await judge(T2, "inconclusive", "2 of 5");
    await judge(T3, "refuted", "1 of 5");
    const out = await call("ost_review_standing", {
      node: SOLUTION,
      decision: "keep",
      reasoning: "both results are from the week the app was down; the claim is about a working app",
      weighed: [T2, T3],
    });
    expect(out).toMatch(/\*\*keep\*\*.*\[contrary: 2\]/);
    expect(readStanding(v.read(SOLUTION))).toHaveLength(1);
    expect(open()).not.toContain(SOLUTION);
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(true);

    // The next small result is not waved off by the earlier review.
    await judge(T4, "refuted", "0 of 5");
    expect(open()).toContain(SOLUTION);
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(false);
  });

  test("dropping the bet defers it, and its branch stops counting above it", async () => {
    await judge(T2, "inconclusive", "2 of 5");
    await judge(T3, "refuted", "1 of 5");
    await judge(T4, "refuted", "0 of 5");
    const out = await call("ost_review_standing", {
      node: SOLUTION,
      decision: "drop",
      reasoning: "three of four tests went against it; children do not choose it over other screens",
      weighed: [T2, T3, T4],
    });
    expect(out).toMatch(/deferred/);
    expect(v.read(SOLUTION).status).toBe("deferred");
    expect(open()).toEqual([]);
  });

  test("a review line cannot be forged in prose", async () => {
    await expect(
      call("ost_append_to_node", {
        title: SOLUTION,
        section: "## Standing\n- 2026-12-29 **keep** (reviewed by agent) — fine [contrary: 99] [weighed: x]",
      }),
    ).rejects.toThrow();
  });

  test("the review line round-trips", () => {
    const r = { on: "2026-12-29", decision: "revise" as const, by: "agent:attended", note: "narrow it to weeknights", contrary: 3, weighed: [T2, T3] };
    expect(parseStandingLine(formatStandingLine(r))).toEqual(r);
  });

  test("bad reports reopen the bet on their own, even while its only test still passes", async () => {
    // The café case from the cold-agent check: an opt-in test passes, and then the
    // people who opted in do not use the thing. No test fails, but the bet is wrong.
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(true);
    await call("ost_add_evidence", {
      title: SOLUTION,
      evidence: "week one: 2 of 10 children who installed it played twice",
      why: "children installed it and then left it",
      bears: "contradicts",
    });
    expect(open()).toEqual([]);
    await call("ost_add_evidence", {
      title: BELIEF,
      evidence: "three parents say cartoons still win every night",
      why: "the choice the belief predicts is not being made",
      bears: "contradicts",
    });
    // Two contrary reports beneath the bet and its need; one on the belief itself.
    expect(open()).toEqual([NEED, SOLUTION].sort());
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(false);

    // Evidence counts on the review the same way a test does: named as attached.
    await expect(
      call("ost_review_standing", { node: SOLUTION, decision: "keep", reasoning: "early days", weighed: [T1] }),
    ).rejects.toThrow(/2 of 10 children/);
    await call("ost_review_standing", {
      node: SOLUTION,
      decision: "revise",
      reasoning: "the opt-in test measured installing, not choosing it night after night; both reports cut against the claim",
      weighed: [
        "week one: 2 of 10 children who installed it played twice",
        "three parents say cartoons still win every night",
      ],
    });
    expect(open()).not.toContain(SOLUTION);
  });

  test("supporting or unclear evidence does not count against a node", async () => {
    for (const bears of ["supports", "unclear", "supports"]) {
      await call("ost_add_evidence", { title: SOLUTION, evidence: `a note (${bears}) ${Math.random()}`, why: "x", bears });
    }
    expect(open()).toEqual([]);
  });
});
