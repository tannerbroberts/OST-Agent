/**
 * Evidence debt — what the tree owes before anyone should build.
 *
 * Hunger for evidence and the urge to ship compete for the same attention, and
 * delivery wins by default. This is the deterministic half of the answer: for
 * every solution, has any assumption beneath it actually been tested, or is the
 * idea still resting on the fact that someone liked it?
 *
 * The judgement is mechanical on purpose — it never asks whether the RIGHT
 * assumption was tested, only whether any test recorded a result. That is a
 * floor, not a verdict: a human still decides whether the riskiest assumption
 * was the one that got run.
 */
import type { OstNode } from "../ost/node.js";
import { openStandings } from "./standing.js";
import { titlesMatch } from "../ost/sanitize.js";
import { isCurrent, promotionRecorded, readVerdicts, type VerdictEntry } from "../ost/verdicts.js";
import { compareReading } from "../ost/criteria.js";
import { askedOf, thresholdKindOf } from "./coverage.js";
import { byTitle, testsUnderSolution } from "../processes/tree.js";

export type DebtState = "untested" | "proposed" | "tested";

export interface SolutionDebt {
  title: string;
  state: DebtState;
  testsProposed: number;
  testsRun: number;
  /** Tests whose current answer is the agent's judgement, with no person's verdict over it. */
  testsJudged: number;
  /** Titles of proposed-but-unanswered tests — what to go run. */
  outstanding: string[];
  /** Titles of tests whose every verdict new evidence has overtaken — what to reconsider. */
  toReconsider: string[];
}

export interface EvidenceDebt {
  solutions: SolutionDebt[];
  totals: { solutions: number; untested: number; proposed: number; tested: number };
}

/**
 * The test's bar, if it has fixed one: the pre-committed threshold, read the way
 * `ost-agent debt` reads it, and only when it is actually a bar.
 */
export function barOf(test: OstNode): string | null {
  return thresholdKindOf(test) === "bound" ? askedOf(test) : null;
}

/**
 * How much a verdict shows of its own basis — the difference between a finding
 * and an opinion.
 *
 * - `checked`: it states a reading and the evidence, against the bar the test had
 *   fixed, and the reading meets or misses that bar by arithmetic, in agreement
 *   with the verdict ({@link ../ost/criteria.ts}).
 * - `reasoned`: it states a reading and the evidence against the fixed bar, but
 *   the comparison cannot be made mechanically, so it stands on its reasoning.
 * - `contradicted`: the arithmetic says the opposite of the verdict. It counts
 *   for nothing.
 * - `unbarred`: it states a reading and evidence, but the test fixed no bar
 *   before it — there was nothing for it to pass or fail against.
 * - `asserted`: no reading or no evidence — "it passed", and nothing to check.
 *
 * Only `checked` and `reasoned` are strong. The operator's rule, 2026-12-28: a
 * bare "a person said it passes" is how a tree fills with superstition instead
 * of understanding, so a person's verdict is not exempt from showing its basis.
 */
export type VerdictBasis = "checked" | "reasoned" | "contradicted" | "unbarred" | "asserted";

export function basisOf(entry: VerdictEntry): VerdictBasis {
  if (!entry.reading || entry.weighed.length === 0) return "asserted";
  if (!entry.bar) return "unbarred";
  if (entry.verdict === "inconclusive") return "reasoned";
  const cmp = compareReading(entry.bar, entry.reading);
  if (cmp === "unknown") return "reasoned";
  const agrees = (entry.verdict === "supported" && cmp === "meets") || (entry.verdict === "refuted" && cmp === "misses");
  return agrees ? "checked" : "contradicted";
}

const isStrong = (b: VerdictBasis) => b === "checked" || b === "reasoned";
/**
 * A person's result that states its reading and evidence opens the gate even
 * when the test fixed no bar first (`unbarred`): they measured something and
 * said where it came from. It is still not grounded — there was nothing for it
 * to pass or fail against — so it stays in `verdictsToGround` until the test is
 * sharpened and judged against a bar. A bare "it passed" (`asserted`) opens
 * nothing.
 */
const showsBasis = (b: VerdictBasis) => isStrong(b) || b === "unbarred";

/**
 * Does this verdict still stand against the test as it is now? Not when new
 * evidence has landed since (its evidence version is behind), and not when the
 * bar it was given against has since been changed — moving the criteria
 * reopens every verdict given against the old ones.
 */
export function isLive(entry: VerdictEntry, test: OstNode): boolean {
  if (!isCurrent(entry, test)) return false;
  if (entry.bar && entry.bar !== barOf(test)) return false;
  return true;
}

/**
 * The test's answer: among live, uncontradicted verdicts, a person's strong one,
 * then the agent's strong one, then a person's weak one. A person outranks the
 * agent at the same strength; a verdict that shows its basis outranks one that
 * does not, whoever gave it.
 */
export function answerOf(test: OstNode): (VerdictEntry & { basis: VerdictBasis }) | null {
  const live = readVerdicts(test)
    .entries.filter((e) => isLive(e, test))
    .map((e) => ({ ...e, basis: basisOf(e) }))
    .filter((e) => e.basis !== "contradicted");
  const pick = (source: "person" | "agent", ok: (b: VerdictBasis) => boolean) => {
    const xs = live.filter((e) => e.source === source && ok(e.basis));
    return xs.length ? xs[xs.length - 1] : null;
  };
  return (
    pick("person", isStrong) ??
    pick("agent", isStrong) ??
    pick("person", (b) => b === "unbarred") ??
    pick("person", () => true) ??
    pick("agent", () => true)
  );
}

/**
 * A test counts as run — the build gate's question — when a PERSON answered it
 * and showed the basis: a live verdict under `## Results` stating its reading
 * and the evidence it came from (against the bar, where the test fixed one). Or a promotion to
 * `validated` that `ost-agent promote` recorded in `## History`.
 *
 * What does not count: a hand-written block not in the verdict shape; a
 * `validated` with no promotion on the record; a verdict new evidence or a moved
 * bar has overtaken; and a bare "supported" with no reading or no evidence,
 * which is an opinion. The agent's judgements are not results — see
 * {@link hasVerdict}, and {@link gateSolution} for the operator's opt-in.
 */
export function hasRecordedResult(test: OstNode): boolean {
  if (test.status === "validated" && promotionRecorded(test)) return true;
  return readVerdicts(test).entries.some((e) => e.source === "person" && isLive(e, test) && showsBasis(basisOf(e)));
}

/**
 * Does this test have an answer at all — any live verdict, however weak? This is
 * what coverage reads: the question has been answered, and whether the answer
 * shows its work is {@link needsGrounding}'s question.
 */
export function hasVerdict(test: OstNode): boolean {
  if (test.status === "validated" && promotionRecorded(test)) return true;
  return answerOf(test) !== null;
}

/** Is this test's answer the agent's strong judgement, with no person's strong verdict over it? */
export function answeredByJudgementOnly(test: OstNode): boolean {
  if (hasRecordedResult(test)) return false;
  const a = answerOf(test);
  return a !== null && a.source === "agent" && isStrong(a.basis);
}

/** Does this test carry verdicts that new evidence or a moved bar overtook, with nothing live in their place? */
export function needsReconsidering(test: OstNode): boolean {
  if (hasVerdict(test)) return false;
  return readVerdicts(test).entries.some((e) => !isLive(e, test));
}

/**
 * Is this test answered only by a verdict that does not show its basis — a
 * person's bare "it passed", a verdict given with no bar to pass, or one the
 * arithmetic contradicts? These are the loose learnings the agent is asked to
 * push toward something checkable: fix a bar if the test has none
 * (`ost_sharpen_test`), then judge it against the evidence with a reading.
 */
export function needsGrounding(test: OstNode): boolean {
  if (test.status === "validated" && promotionRecorded(test)) return false;
  const a = answerOf(test);
  if (a) return !isStrong(a.basis);
  const live = readVerdicts(test).entries.filter((e) => isLive(e, test));
  return live.some((e) => basisOf(e) === "contradicted");
}

/** Per-solution debt across the whole tree, plus totals. */
export function computeEvidenceDebt(tree: readonly OstNode[]): EvidenceDebt {
  // Indexed once, not once per solution: the walk is two hops now, and doing it
  // as a whole-tree filter per solution is the O(solutions × nodes) shape that
  // `buildable.ts` already had to undo after it blew the wall-clock budget.
  const index = byTitle([...tree]);
  const solutions = tree
    .filter((n) => n.layer === "Solution")
    .map((sol) => {
      const tests = testsUnderSolution(sol, index);
      const run = tests.filter(hasRecordedResult);
      const state: DebtState = tests.length === 0 ? "untested" : run.length === 0 ? "proposed" : "tested";
      return {
        title: sol.title,
        state,
        testsProposed: tests.length,
        testsRun: run.length,
        testsJudged: tests.filter(answeredByJudgementOnly).length,
        outstanding: tests.filter((t) => !hasVerdict(t)).map((t) => t.title),
        toReconsider: tests.filter(needsReconsidering).map((t) => t.title),
      };
    });

  return {
    solutions,
    totals: {
      solutions: solutions.length,
      untested: solutions.filter((s) => s.state === "untested").length,
      proposed: solutions.filter((s) => s.state === "proposed").length,
      tested: solutions.filter((s) => s.state === "tested").length,
    },
  };
}

export interface GateVerdict {
  cleared: boolean;
  reason: string;
  debt?: SolutionDebt;
}

export interface GateOptions {
  /**
   * May the agent's reasoned judgements open the gate? Off by default: one agent
   * call must never be able to flip a gate on its own authority (P10,
   * `test/security/no-single-call-flips-a-gate.test.ts`). An operator who wants
   * the agent's reading of the evidence to decide turns it on in
   * `ost.config.yaml` (`evidence.agentJudgementsClearGate: true`) — the
   * permissive direction is a person's call, made once, in their own file.
   */
  agentJudgementsClearGate?: boolean;
}

/**
 * The gate: may work start on this solution? Clears when some test beneath it
 * has a person's verdict — or, where the operator allows it, the agent's
 * judgement. Refusals name what to go run or reconsider.
 */
export function gateSolution(tree: readonly OstNode[], title: string, opts: GateOptions = {}): GateVerdict {
  // Matched through the sanitizer: the caller names the title they created,
  // the tree carries the title the filesystem allowed.
  const solution = tree.find((n) => n.layer === "Solution" && titlesMatch(n.title, title));
  if (!solution) {
    return { cleared: false, reason: `"${title}" is not in the tree as a Solution — nothing to gate against` };
  }
  const debt = computeEvidenceDebt(tree).solutions.find((s) => titlesMatch(s.title, title))!;
  const reconsider = debt.toReconsider.length
    ? ` ${debt.toReconsider.length} test(s) have verdicts new evidence overtook and must be reconsidered: ${debt.toReconsider.join("; ")}.`
    : "";

  // Contrary results piling up beneath a solution put its standing in question,
  // and a solution in question does not clear, however it cleared before.
  const open = openStandings(tree).find((o) => titlesMatch(o.title, solution.title));
  if (open) {
    return {
      cleared: false,
      reason:
        `"${title}" has ${open.contrary.length} refuted or inconclusive result(s) or contradicting evidence beneath it ` +
        `(${open.reviewed ? `${open.reviewed} at its last review` : "never reviewed"}) — review its standing with ` +
        `\`ost_review_standing\` (keep, revise or drop), weighing each: ${open.contrary.join("; ")}.`,
      debt,
    };
  }
  if (debt.state === "tested") {
    return { cleared: true, reason: `${debt.testsRun} of ${debt.testsProposed} assumption test(s) recorded a result`, debt };
  }
  if (debt.state === "untested") {
    return {
      cleared: false,
      reason: `"${title}" has no assumption test beneath it — surface one and run it before building`,
      debt,
    };
  }
  if (debt.testsJudged > 0) {
    if (opts.agentJudgementsClearGate) {
      return {
        cleared: true,
        reason:
          `${debt.testsJudged} of ${debt.testsProposed} assumption test(s) judged by the agent from the evidence they weighed ` +
          `(no person's verdict yet; this vault lets judgements clear the gate)`,
        debt,
      };
    }
    return {
      cleared: false,
      reason:
        `"${title}" has ${debt.testsJudged} test(s) answered only by the agent's judgement — a person confirms one with ` +
        `\`ost-agent result\`, or the operator lets judgements open gates with \`evidence.agentJudgementsClearGate: true\`.` +
        reconsider,
      debt,
    };
  }
  if (debt.toReconsider.length > 0 && debt.outstanding.length === 0) {
    return { cleared: false, reason: `"${title}" has no current verdict.${reconsider}`, debt };
  }
  return {
    cleared: false,
    reason: `"${title}" has ${debt.testsProposed} proposed assumption test(s), none run:${reconsider} ${debt.outstanding.join("; ")}`,
    debt,
  };
}
