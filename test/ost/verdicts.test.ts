/**
 * Evidence-agnostic verdicts: the agent's reasoned judgement, a person's result
 * outranking it, and new evidence forcing both to be reconsidered.
 *
 * Asked for on 2026-12-28 in the operator's words: "it should be evidence
 * agnostic, leveraging LLM reasoning for decisions, able to reevaluate decisions
 * during updates … the update path forces reconsiderations where needed." These
 * specs pin each clause to the mechanism that answers it:
 *
 * 1. **LLM reasoning for decisions** — `ost_judge_test` records the agent's
 *    verdict with its reasoning and the evidence it weighed, labelled as the
 *    agent's. It answers the test for coverage and `done`.
 * 2. **A person outranks it** — a person's `ost-agent result` on the same test is
 *    the test's answer, and the build gate reads a person's verdict unless the
 *    operator's own config lets judgements open it.
 * 3. **Re-evaluated on update** — `ost_add_evidence` (or a changed rung) moves
 *    the test's evidence version; every verdict given against an older one stops
 *    counting and the test lands in `verdictsToReconsider`, which blocks `done`.
 * 4. **Hand edits are not verdicts** — a free-form `## Results` block and a
 *    `status: validated` with no promotion on the record count for nothing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { initVault } from "../../src/runner/init.js";
import { buildPassContext } from "../../src/runner/context.js";
import { buildOstTools, type ToolContext } from "../../src/security/tools.js";
import { computeNextWork } from "../../src/mcp/next-work.js";
import { gateSolution, hasRecordedResult, hasVerdict } from "../../src/eval/evidence-debt.js";
import { checkInvariants } from "../../src/eval/invariants.js";
import { recordResult } from "../../src/ost/results.js";
import { currentVerdict, parseVerdictLine, formatVerdictLine, readVerdicts } from "../../src/ost/verdicts.js";
import type { Vault } from "../../src/ost/vault.js";
import { writeEvidence } from "../../src/processes/tree.js";

const OUTCOME = "More parents of kindergarteners find and use the app";
const NEED = "Parents can't find a homework app their child will use";
const SOLUTION = "List the app where teachers already share resources";
const BELIEF = "Parents look for apps where teachers share resources";
const TEST = "Interview ten parents about where they look";

let dir: string;
let v: Vault;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-verdicts-"));
  await initVault(dir, OUTCOME, OUTCOME);
  v = buildPassContext(dir).vault;
  v.createNode({ title: NEED, layer: "Opportunity", evidence: "assertion", body: "A need.", tags: [], links: [] });
  v.linkNodes(OUTCOME, NEED);
  v.createNode({ title: SOLUTION, layer: "Solution", evidence: "assertion", body: "A solution.", tags: [], links: [] });
  v.linkNodes(NEED, SOLUTION);
  v.createNode({ title: BELIEF, layer: "Assumption", evidence: "assertion", body: "A belief.", tags: [], links: [] });
  v.linkNodes(SOLUTION, BELIEF);
  v.createNode({
    title: TEST,
    layer: "AssumptionTest",
    evidence: "assertion",
    lane: "humans-required",
    threshold: "at least 6 of 10 name a teacher-run site",
    body: "Ten interviews.",
    tags: [],
    links: [],
  });
  v.linkNodes(BELIEF, TEST);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function tools(extra: Partial<ToolContext> = {}) {
  return buildOstTools({ vault: v, dir, remote: { enabled: false }, surface: "attended", ...extra });
}
async function call(name: string, input: Record<string, unknown>, extra: Partial<ToolContext> = {}): Promise<string> {
  const t = tools(extra).find((x) => x.name === name)!;
  return (await (t as unknown as { run: (i: unknown) => Promise<string> }).run(input)) as string;
}
const node = (title: string) => v.read(title);
const judge = (verdict: "supported" | "refuted" | "inconclusive" = "supported") =>
  call("ost_judge_test", {
    test: TEST,
    verdict,
    reasoning: "7 of the 10 interview notes name a teacher-run site first",
    reading: verdict === "refuted" ? "3 of 10" : "7 of 10",
    counted: "10 parents interviewed at one school",
    weighed: ["INBOX:2026-12-20-interviews.md"],
    uncovered: "parents outside one school",
  });

describe("the verdict line is one shape, written and read by the same module", () => {
  test("a person's and the agent's lines round-trip", () => {
    const person = "2026-12-28 **supported** (ran by Tanner) — 8 of 10 said yes [reading: as recorded] [weighed: the run's notes]";
    expect(parseVerdictLine(person, "person")).toMatchObject({ verdict: "supported", by: "Tanner", source: "person" });
    const agent = formatVerdictLine({
      source: "agent",
      on: "2026-12-28",
      verdict: "refuted",
      by: "agent:attended",
      note: "only 2 of 9 replies",
      weighed: ["INBOX:survey.md", "Parents ask teachers first"],
      evidenceVersion: 2,
    });
    expect(parseVerdictLine(agent, "agent")).toMatchObject({
      verdict: "refuted",
      by: "agent:attended",
      evidenceVersion: 2,
      weighed: ["INBOX:survey.md", "Parents ask teachers first"],
    });
  });

  test("an agent's line filed under Results is not a person's verdict", () => {
    expect(parseVerdictLine("2026-12-28 **supported** (judged by agent) — x [weighed: y]", "person")).toBeNull();
  });
});

describe("the agent judges; a person outranks", () => {
  test("a judgement answers the test, labelled as the agent's, and is not a person's result", async () => {
    const out = await judge();
    expect(out).toContain("judged by agent:attended");
    const t = node(TEST);
    expect(hasVerdict(t)).toBe(true);
    expect(hasRecordedResult(t)).toBe(false);
    expect(currentVerdict(t)?.source).toBe("agent");
    expect(t.body).toMatch(/## Judgements/);
  });

  test("a judgement must name the evidence it weighed", async () => {
    await expect(
      call("ost_judge_test", { test: TEST, verdict: "supported", reasoning: "seems right", reading: "7 of 10", counted: "10 parents", weighed: [], uncovered: "x" }),
    ).rejects.toThrow(/evidence it weighed/);
  });

  test("a person's result on the same test is the test's answer", async () => {
    await judge("supported");
    recordResult(dir, { test: TEST, verdict: "refuted", reading: "as recorded", cites: ["the run's notes"], note: "3 of 10", by: "Tanner", uncovered: "one school" });
    const t = node(TEST);
    expect(currentVerdict(t)).toMatchObject({ source: "person", verdict: "refuted" });
    expect(hasRecordedResult(t)).toBe(true);
  });

  test("the gate reads a person's verdict, and the agent's only where the operator opts in", async () => {
    await judge();
    const tree = v.readTree();
    expect(gateSolution(tree, SOLUTION).cleared).toBe(false);
    expect(gateSolution(tree, SOLUTION).reason).toMatch(/agentJudgementsClearGate/);
    expect(gateSolution(tree, SOLUTION, { agentJudgementsClearGate: true }).cleared).toBe(true);
    // The tool reads the same switch from its context.
    expect(await call("ost_gate", { solution: SOLUTION })).toMatch(/BLOCKED/);
    expect(await call("ost_gate", { solution: SOLUTION }, { agentJudgementsClearGate: true })).toMatch(/CLEARED/);
  });
});

describe("new evidence forces reconsideration", () => {
  test("adding evidence reopens the verdict, the test lands in verdictsToReconsider, and done waits", async () => {
    await judge();
    expect(computeNextWork(v, dir, 1).verdictsToReconsider).toEqual([]);

    const out = await call("ost_add_evidence", {
      title: BELIEF,
      evidence: "INBOX:2026-12-27-second-round.md",
      why: "five more interviews, most of them naming the app store",
      bears: "contradicts",
    });
    expect(out).toContain(`Reopened 1 test(s)`);
    const t = node(TEST);
    expect(t.evidenceVersion).toBe(1);
    expect(hasVerdict(t)).toBe(false);
    const work = computeNextWork(v, dir, 1);
    expect(work.verdictsToReconsider).toEqual([TEST]);
    expect(work.done).toBe(false);
    expect(work.summary).toMatch(/reconsider/);
  });

  test("a fresh judgement against the new evidence clears it", async () => {
    await judge();
    await call("ost_add_evidence", { title: TEST, evidence: "INBOX:later.md", why: "contradicts", bears: "contradicts" });
    await judge("inconclusive");
    const t = node(TEST);
    expect(currentVerdict(t)).toMatchObject({ source: "agent", verdict: "inconclusive", evidenceVersion: 1 });
    expect(computeNextWork(v, dir, 1).verdictsToReconsider).toEqual([]);
  });

  test("a person's verdict is reopened too, and stops opening the gate until reconsidered", () => {
    recordResult(dir, { test: TEST, verdict: "supported", reading: "as recorded", cites: ["the run's notes"], note: "8 of 10", by: "Tanner", uncovered: "one school" });
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(true);
    v.addEvidence(TEST, "a survey of 200 parents", "a much larger sample");
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(false);
    expect(gateSolution(v.readTree(), SOLUTION).reason).toMatch(/must be reconsidered/);
  });

  test("a changed rung reopens; an unchanged one does not", async () => {
    await judge();
    v.setEvidence(BELIEF, "assertion", "same rung");
    expect(node(TEST).evidenceVersion ?? 0).toBe(0);
    v.setEvidence(BELIEF, "stated", "a parent said so directly");
    expect(node(TEST).evidenceVersion).toBe(1);
  });

  test("evidence attached to a test counts as mapped, so it does not also wait as unmapped", () => {
    const id = "INBOX:2026-12-28-second-school.md";
    writeEvidence(dir, { id, source: "inbox", title: "second school", timestamp: "2026-12-28T00:00:00Z", body: "two parents ignore the newsletter" }, "founder");
    expect(computeNextWork(v, dir, 1).unmappedEvidence.map((e) => e.id)).toContain(id);
    v.addEvidence(BELIEF, id, "cuts against the first round");
    expect(computeNextWork(v, dir, 1).unmappedEvidence.map((e) => e.id)).not.toContain(id);
  });

  test("evidence on a Solution reopens no verdict; evidence never goes on the Outcome", () => {
    recordResult(dir, { test: TEST, verdict: "supported", reading: "8 of 10", cites: ["the notes"], note: "8 of 10", by: "Tanner", uncovered: "one school" });
    expect(v.addEvidence(SOLUTION, "a report", "bears on the idea", "supports").reopened).toEqual([]);
    expect(hasRecordedResult(node(TEST))).toBe(true);
    expect(() => v.addEvidence(OUTCOME, "x", "y")).toThrow(/Opportunity, a Solution, an Assumption or an AssumptionTest/);
  });
});

describe("a hand edit is not a verdict", () => {
  test("a free-form Results block counts for nothing and check names it", () => {
    v.appendUnderSection(TEST, "## Results", "- Verdict: threshold met");
    const t = node(TEST);
    expect(readVerdicts(t).malformed).toEqual(["Verdict: threshold met"]);
    expect(hasRecordedResult(t)).toBe(false);
    expect(gateSolution(v.readTree(), SOLUTION).cleared).toBe(false);
    expect(checkInvariants(v.readTree()).map((x) => x.rule)).toContain("malformed-verdict");
  });

  test("validated with no promotion on the record is not a result, and check names it", () => {
    v.setStatus(TEST, "validated");
    expect(hasRecordedResult(node(TEST))).toBe(false);
    expect(checkInvariants(v.readTree()).map((x) => x.rule)).toContain("validated-without-promotion");
    v.promoteToValidated(TEST, "Tanner", "the interviews held");
    expect(hasRecordedResult(node(TEST))).toBe(true);
    expect(checkInvariants(v.readTree()).map((x) => x.rule)).not.toContain("validated-without-promotion");
  });
});

describe("criteria first, and every verdict shows its basis", () => {
  const LOOSE = "Ask a few parents how they found the app";
  beforeEach(() => {
    v.createNode({ title: LOOSE, layer: "AssumptionTest", evidence: "assertion", lane: "humans-required", body: "Chat at pickup.", tags: [], links: [] });
    v.linkNodes(BELIEF, LOOSE);
  });

  test("the agent cannot judge a test that has no bar; sharpening gives it one in the open", async () => {
    const ask = { test: LOOSE, verdict: "supported", reasoning: "they liked it", reading: "4 of 5", counted: "5 parents at pickup", weighed: ["INBOX:pickup.md"], uncovered: "one school" };
    await expect(call("ost_judge_test", ask)).rejects.toThrow(/no fixed bar/);
    const out = await call("ost_sharpen_test", {
      test: LOOSE,
      claim: "parents find the app through the teacher",
      measure: "count parents who name the teacher as how they found it",
      threshold: "at least 3 of 5",
      why: "the loose chat had no pass mark",
    });
    expect(out).toMatch(/at least 3 of 5/);
    expect(node(LOOSE).body).toMatch(/## Criteria/);
    const line = await call("ost_judge_test", ask);
    expect(line).toContain("[reading: 4 of 5]");
    expect(line).toContain("[bar: at least 3 of 5]");
  });

  test("a judgement whose reading contradicts its verdict is refused, by arithmetic", async () => {
    await expect(
      call("ost_judge_test", { test: TEST, verdict: "supported", reasoning: "close enough", reading: "4 of 10", counted: "10 parents", weighed: ["INBOX:x.md"], uncovered: "u" }),
    ).rejects.toThrow(/misses the bar/);
  });

  test("a person's bare say-so opens nothing until it is grounded", () => {
    recordResult(dir, { test: LOOSE, verdict: "supported", note: "it's good", by: "Tanner", uncovered: "one school" });
    const t = node(LOOSE);
    expect(hasRecordedResult(t)).toBe(false);
    expect(computeNextWork(v, dir, 1).verdictsToGround).toContain(LOOSE);
  });

  test("a person's verdict that contradicts its own reading waits to be grounded", () => {
    recordResult(dir, { test: TEST, verdict: "supported", reading: "4 of 10", cites: ["the notes"], note: "looked fine", by: "Tanner", uncovered: "u" });
    expect(computeNextWork(v, dir, 1).verdictsToGround).toContain(TEST);
  });

  test("moving the bar reopens the verdicts judged against the old one", async () => {
    await judge();
    expect(hasVerdict(node(TEST))).toBe(true);
    await call("ost_sharpen_test", {
      test: TEST,
      claim: "most parents look where teachers share",
      measure: "count interviews naming a teacher-run site first",
      threshold: "at least 8 of 10",
      why: "six of ten was too low to act on",
    });
    expect(hasVerdict(node(TEST))).toBe(false);
    expect(computeNextWork(v, dir, 1).verdictsToReconsider).toContain(TEST);
  });
});

/**
 * The two number gaps a cold agent found on 2026-12-29: nothing said what to do
 * when reports' numbers disagree, and nothing checked that a reading counts the
 * people its bar names.
 */
describe("a verdict says who it counted, and does not pick between numbers that disagree", () => {
  const base = { test: TEST, reasoning: "read the notes against the bar", weighed: ["INBOX:2026-12-20-interviews.md"], uncovered: "one school" };

  test("a judgement must say who its reading counted, and the line carries it beside the bar", async () => {
    await expect(call("ost_judge_test", { ...base, verdict: "supported", reading: "7 of 10" })).rejects.toThrow(/counted/);
    const out = await call("ost_judge_test", { ...base, verdict: "supported", reading: "7 of 10", counted: "10 parents at one school's pickup" });
    expect(out).toContain("[counted: 10 parents at one school's pickup]");
    expect(out).toMatch(/Check \[counted\] against \[bar\]/);
    const entry = currentVerdict(node(TEST))!;
    expect(entry.counted).toBe("10 parents at one school's pickup");
    expect(entry.bar).toBeTruthy();
  });

  test("a reading whose denominator is not who it says it counted is refused", async () => {
    await expect(
      call("ost_judge_test", { ...base, verdict: "refuted", reading: "2 of 10", counted: "8 regulars who came in that week" }),
    ).rejects.toThrow(/counts 10, but `counted`/);
    // The same people, named with a number and a date range, agree.
    await call("ost_judge_test", { ...base, verdict: "refuted", reading: "2 of 10", counted: "the 10 who opted in, Dec 1-7" });
  });

  test("a person's result can say who it counted, and is held to the same arithmetic", () => {
    expect(() =>
      recordResult(dir, { test: TEST, verdict: "supported", reading: "7 of 10", counted: "12 parents", cites: ["notes"], note: "n", by: "Tanner", uncovered: "u" }),
    ).toThrow(/counts 10/);
    const line = recordResult(dir, { test: TEST, verdict: "supported", reading: "7 of 10", counted: "10 parents", cites: ["notes"], note: "n", by: "Tanner", uncovered: "u" });
    expect(line).toContain("[counted: 10 parents]");
  });

  test("reports whose numbers do not line up force inconclusive, and are named on the line", async () => {
    const conflicts = ["till tally: 7 of 10 said yes", "week-one report: 10 regulars opted in"];
    await expect(
      call("ost_judge_test", { ...base, verdict: "refuted", reading: "2 of 10", counted: "10 regulars said to have opted in", conflicts }),
    ).rejects.toThrow(/do not line up/);
    const out = await call("ost_judge_test", {
      ...base,
      verdict: "inconclusive",
      reading: "2 of 10",
      counted: "10 regulars said to have opted in",
      conflicts,
    });
    expect(out).toContain("[conflicts: till tally: 7 of 10 said yes; week-one report: 10 regulars opted in]");
    expect(currentVerdict(node(TEST))!.conflicts).toEqual(conflicts);
  });

  test("the new parts round-trip, and a line without them still parses", () => {
    const v1 = {
      source: "agent" as const,
      on: "2026-12-30",
      verdict: "inconclusive" as const,
      by: "agent:attended",
      note: "the counts disagree",
      reading: "2 of 10",
      counted: "10 regulars said to have opted in",
      bar: "at least 5 of 10",
      conflicts: ["till tally 7 of 10", "week-one report 10"],
      weighed: ["INBOX:a.md"],
    };
    expect(parseVerdictLine(formatVerdictLine(v1), "agent")).toEqual(v1);
    const old = "2026-12-28 **supported** (ran by Tanner) — fine [reading: 7 of 10] [bar: at least 6 of 10] [weighed: notes]";
    expect(parseVerdictLine(old, "person")).not.toHaveProperty("counted");
  });
});
