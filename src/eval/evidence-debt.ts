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
import { titlesMatch } from "../ost/sanitize.js";
import { currentVerdict, promotionRecorded, staleVerdicts } from "../ost/verdicts.js";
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
 * A test counts as run when a PERSON answered it: a current, well-formed verdict
 * under `## Results` (written by `ost-agent result`), or a promotion to
 * `validated` that `ost-agent promote` recorded in `## History`.
 *
 * Three things that used to count no longer do, each because something that is
 * not a person's verdict could produce it:
 *
 * - **a `## Results` heading with anything under it.** A cold agent with no plugin
 *   wrote "Verdict: threshold met" by hand and the gate cleared. Only a line in
 *   the verdict shape counts now ({@link ../ost/verdicts.ts}); others are
 *   reported as malformed.
 * - **`status: validated` with no promotion on the record** — a hand edit.
 * - **a verdict new evidence has overtaken.** It stays on the record and stops
 *   counting until it is reconsidered (`staleVerdicts`).
 *
 * The agent's own judgements are NOT results: see {@link hasVerdict}. This
 * predicate is what the build gate reads, and a person's verdict is still what
 * opens it unless the operator says otherwise ({@link gateSolution}).
 */
export function hasRecordedResult(test: OstNode): boolean {
  if (test.status === "validated" && promotionRecorded(test)) return true;
  return currentVerdict(test)?.source === "person";
}

/**
 * Does this test have an answer at all — a person's, or the agent's reasoned
 * judgement? This is what coverage and "tested" counts read: evidence-agnostic,
 * and honest about who answered.
 */
export function hasVerdict(test: OstNode): boolean {
  return hasRecordedResult(test) || currentVerdict(test) !== null;
}

/** Is this test's current answer the agent's judgement, with no person's verdict over it? */
export function answeredByJudgementOnly(test: OstNode): boolean {
  return !hasRecordedResult(test) && currentVerdict(test)?.source === "agent";
}

/** Does this test carry verdicts that new evidence overtook, with nothing current in their place? */
export function needsReconsidering(test: OstNode): boolean {
  return !hasRecordedResult(test) && staleVerdicts(test).length > 0;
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
