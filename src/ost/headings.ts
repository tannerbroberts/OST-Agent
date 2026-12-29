/**
 * Reserved headings — the sections the agent may name but never author.
 *
 * A handful of `## Headings` are not prose. They are the inputs the evaluators
 * read as proof that something happened outside the tree: `## Results` says a
 * test was RUN, `## Uncovered` says a person wrote down what a run left out.
 * Every gate in the repo that clears a Solution, backs a measurement rung, or
 * counts coverage debt is reading one of them.
 *
 * "The agent may never run a test or record a result" (`ost/results.ts`) was
 * discipline until now: every free-text parameter on the tool surface reaches
 * `appendUnderHeading`, which splices the caller's string in as LINES, so a
 * newline and six characters turned a status note into a recorded result. Six
 * separate arguments could do it — `section`, `body`, the `note` on two tools,
 * `issue`, and `why` — which is why the guard cannot live on any one of them.
 *
 * The separation that makes this work is a property of the WRITER, not of the
 * string: `Vault.appendUnderSection` takes the heading as its own parameter and
 * runs the content guard on the LINE only. So the human path (`recordResult`,
 * CLI-only, off every allowlist) names a reserved heading in the argument
 * position no tool call can reach, while the agent's content is scanned for one.
 * The unsafe value is not refused case by case; there is no argument the agent
 * can put it in — the {@link ../security/tools.ts} `ost_flag_humans_required`
 * shape, transposed from a parameter onto a value.
 *
 * The set is data and it is short on purpose. A reserved heading costs the agent
 * a word it can no longer write, so the bar is that a gate reads it as a
 * measurement — not that it looks official.
 */

/** The heading a recorded result lives under — read by every evidence gate. */
export const RESULTS_HEADING = "## Results";

/** The heading a run's stated limits live under — read by the coverage debt count. */
export const UNCOVERED_HEADING = "## Uncovered";

/**
 * The heading an instrument's observed exit code lives under — read by the build
 * permit.
 *
 * Reserved on the same rule as the other two, and for a reason worth stating
 * plainly: a line here saying an instrument was observed RED is what tells the
 * build half of the loop to go and build something. An agent that could author
 * one could authorize its own build against a test nobody ever ran. So the line
 * is written only by `ost/instrument.ts`, from an exit code it watched a process
 * produce, through `appendUnderSection`'s unscanned heading argument — the same
 * asymmetry that keeps `## Results` a human's.
 *
 * Note what is NOT claimed by a line here: an observation is not a result. Red
 * says "this does not pass yet", which is a fact about the repository, not
 * evidence that the solution is worth building. `## Results` still answers that
 * question and is still a human's alone.
 */
export const INSTRUMENT_LOG_HEADING = "## Instrument Log";

/**
 * The heading a retraction lives under — read by the walk that builds the tree.
 *
 * Append-only is what makes the vault trustworthy and it is also what makes a
 * regretted node permanent: there is no delete, so a node written by mistake is
 * counted, scanned, gated and re-read by every pass forever. Retraction is the
 * way back that does not lose anything — a later append declares the node
 * superseded, names who did it and why, and `Vault.readTreeCensus` stops
 * returning it as a node. The file, its history and the retraction itself all
 * stay on disk and in git.
 *
 * **It is reserved for the strongest reason on this list.** The other three
 * headings let their author clear a gate; this one takes a node out of EVERY
 * gate at once. An agent that could write one would hold a delete — the exact
 * capability `CONTRIBUTING.md` says this product does not have — and would hold
 * it in the one form no invariant could see, because the node the violation
 * hangs off would no longer be in the tree the invariant runs over. That is the
 * `deferred` attack (`ost/census.ts`, `RETIRED_STATUSES`) with nothing left to
 * stop it, which is why `deferred` reaches the duplicate scan and nothing else
 * while this reaches everything.
 *
 * So the line is written only by `ost/results.ts`'s `retractNode`, CLI-only,
 * off every allowlist, through `appendUnderSection`'s unscanned heading
 * argument — the same asymmetry that keeps `## Results` a human's.
 */
export const RETRACTION_HEADING = "## Retraction";

/**
 * The heading a human's reading of the declared external signal lives under, on
 * the root Outcome — read by the gate that decides whether the outcome may be
 * called achieved at all.
 *
 * Reserved for the strongest claim in the tree. `## Results` lets its author
 * clear one node's evidence gate; a line here says the thing the whole tree is
 * pointed at came true, which is the one verdict a model must never be able to
 * return about itself. So the line is written only by
 * `ost/outcome-signal.ts`'s `recordOutcomeSignal`, CLI-only, off every
 * allowlist, through `appendUnderSection`'s unscanned heading argument — the
 * same asymmetry that keeps `## Results` a human's.
 *
 * Note what reserving it buys and what it does not. It makes the *record* typed,
 * so nothing the agent writes into ordinary prose is read by anything as an
 * achievement. It does not stop an agent from writing an English sentence
 * claiming one, which is a different harm with a different (and weaker) answer —
 * see the header of `ost/outcome-signal.ts`.
 */
export const OUTCOME_SIGNAL_HEADING = "## Outcome Signal";

/**
 * The heading a node's own audit trail lives under — appended to, never
 * rewritten, by every mutating method in `Vault`.
 *
 * Reserved for a different reason than the other four: it carries no gate's
 * permit, but a rewrite that does not know about it destroys it just the same.
 * `editProse` and `mergeNodes` replace a node's non-reserved prose wholesale, so
 * before this heading joined the set, an edit whose caller did not reproduce the
 * node's own History section silently dropped every entry in it — three
 * re-parenting records lost in one call, observed and reproduced twice on
 * 2026-08-05 (`ost_edit_node`, "A tool call I got slightly wrong destroyed the
 * note I was filing"). The rule that was supposed to prevent this already
 * existed in prose — "`## History` stays append-only: correct it by appending a
 * new dated line, never by editing an old one" — and the mechanism simply never
 * enforced it, because the section was not in this set.
 */
export const HISTORY_HEADING = "## History";

/**
 * The heading an agent's reasoned verdict on a test lives under.
 *
 * Evidence-agnostic coverage needs somewhere for a verdict that no person ran:
 * the agent reads the evidence a test rests on (interview notes, a survey export,
 * a dashboard number someone dropped in the inbox) and decides whether the
 * threshold was met. That is a decision made by reasoning, and it is kept apart
 * from `## Results` on purpose — a reader must always be able to tell a person's
 * verdict from the agent's, and a person's outranks the agent's.
 *
 * Reserved on the same rule as the rest: a line here is written only by
 * `ost/verdicts.ts`'s `recordJudgement`, reached through the one tool that
 * demands a verdict, its reasoning and the evidence it weighed, and never through
 * free text — so prose cannot pass itself off as a judgement.
 */
export const JUDGEMENTS_HEADING = "## Judgements";

/**
 * The heading evidence attached after the fact lives under (`ost_add_evidence`).
 *
 * Reserved since evidence began saying which way it bears (2026-12-29): a line
 * marked `contradicts` counts toward a node's standing, and the build gate reads
 * that. Adding a line only ever adds to the count, but an edit that could REMOVE
 * one could quietly take a contrary report out of a decision's reckoning, so the
 * section is carried across rewrites like the other reserved ones and written
 * only by `Vault.addEvidence`.
 */
export const EVIDENCE_HEADING = "## Evidence";

/**
 * The heading a standing review lives under (`ost_review_standing`).
 *
 * Reserved: a line here is what closes a node's open standing — the question of
 * whether a Solution, Assumption or Opportunity still deserves its place once
 * contrary results have piled up beneath it — and it records how many contrary
 * results the review saw. Prose that could write one could wave off every
 * future contrary result at once, so a line here is written only by
 * `eval/standing.ts`'s `recordStandingReview`, through the one tool that demands
 * a decision, its reasoning and every contrary result it weighed.
 */
export const STANDING_HEADING = "## Standing";

/**
 * Headings only the human/CLI path may author.
 *
 * `## Results` is B1: `hasRecordedResult` clears `gateSolution`, backs a
 * measurement rung through `unearnedRungs`, and satisfies `checkCorroboration`.
 * `## Uncovered` is B10: `computeCoverageDebt` counts its entries against the
 * result count, so an agent that writes one silences the debt it created.
 * `## Instrument Log` is the build permit: a recorded RED observation is what
 * releases a solution to the build half of the loop, so authoring one is
 * authorizing a build.
 * `## Retraction` is the whole tree: a node carrying one is returned by no read,
 * so authoring one is deleting a node from every count, scan and gate at once.
 * `## History` is the node's own record of what happened to it: nothing a gate
 * reads, but the one section every mutating method promises never to rewrite.
 * `## Outcome Signal` is the verdict at the top: a line there says the mandate
 * the whole tree serves came true, so authoring one is the agent grading its own
 * homework at the only scale where nothing beneath can catch it.
 */
export const RESERVED_HEADINGS: readonly string[] = Object.freeze([
  RESULTS_HEADING,
  UNCOVERED_HEADING,
  INSTRUMENT_LOG_HEADING,
  RETRACTION_HEADING,
  HISTORY_HEADING,
  OUTCOME_SIGNAL_HEADING,
  JUDGEMENTS_HEADING,
  STANDING_HEADING,
  EVIDENCE_HEADING,
]);

/**
 * The closed set of words a `## Results` line may record.
 *
 * The vocabulary lives beside the heading rather than beside the CLI that writes it
 * because two modules read it from opposite ends — `ost/results.ts` validates a filing
 * on the way in, `knowledge/actor-trust.ts` reads a verdict back out to score the actor
 * the result is about — and this is the only file both can import without a cycle.
 * `results.ts` re-exports it, so the writer's spelling is unchanged.
 *
 * It is closed for the same reason `RESERVED_HEADINGS` is: a verdict that can be any
 * string is a verdict a source's standing cannot be computed from. `inconclusive` is a
 * member so that a run which settled nothing has somewhere to land other than silence.
 */
export const VERDICTS = ["supported", "refuted", "inconclusive"] as const;

export type Verdict = (typeof VERDICTS)[number];

/** `## Results` → `Results`. The constants carry the marker so call sites read as the heading they mean. */
function headingName(heading: string): string {
  return heading.replace(/^#+\s*/, "");
}

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Does `body` declare `heading`?
 *
 * This is the UNION of every matcher the readers already use, and it has to be,
 * or the guard is a sieve. The two live readers disagree today: `hasRecordedResult`
 * matches `/^##\s+Results\b/im` — case-insensitive, unanchored to the line start
 * after trimming, and happy with `## Results of the pilot` — while
 * `countEntriesUnder` does trim-equality against the literal, which sees
 * `  ## Results` and misses the trailing-words form. Measured, both directions
 * are reachable: `"  ## Results"` was invisible to the first and visible to the
 * second; `"## Results of the pilot"` the reverse.
 *
 * A guard that matched only one of them would leave the other's spelling open,
 * so this trims the line (taking the second reader's tolerance) and then applies
 * the first reader's word-boundary regex. `###`, `#`, `##Results` and
 * `## Resultsish` are excluded, which is what both readers already do.
 */
export function isHeadingLine(line: string, heading: string): boolean {
  return new RegExp(String.raw`^##\s+${escapeForPattern(headingName(heading))}\b`, "i").test(line.trim());
}

export function declaresHeading(body: string, heading: string): boolean {
  return body.split("\n").some((line) => isHeadingLine(line, heading));
}

/**
 * The list entries directly under a `## Heading`, in order, stopping at the next
 * heading of any level.
 *
 * Only list entries, because prose under a heading is a placeholder ("TODO: fill
 * this in") and a placeholder records nothing. Lives here beside
 * {@link isHeadingLine} for the reason the whole file exists: the readers of a
 * reserved section must not each carry their own idea of where the section
 * starts, or the guard that refuses the heading covers only some of them.
 */
export function entriesUnder(body: string, heading: string): string[] {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => isHeadingLine(l, heading));
  if (start === -1) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (/^#{1,6}\s/.test(trimmed)) break;
    if (/^[-*]\s+\S/.test(trimmed)) out.push(trimmed.replace(/^[-*]\s+/, ""));
  }
  return out;
}

/**
 * The first reserved heading `content` would introduce, or null.
 *
 * Every write the agent can reach passes its content through here. The check is
 * on the content a caller supplies, never on the heading a caller NAMES, because
 * naming one is the human path's argument position.
 */
export function reservedHeadingIn(content: string): string | null {
  for (const heading of RESERVED_HEADINGS) {
    if (declaresHeading(content, heading)) return heading;
  }
  return null;
}
