/**
 * The human's half of the tree: recording a result, promoting a node, retracting
 * one. Three writes the agent may never make, behind one CLI.
 *
 * The agent may never run a test or record a result: that rule is what keeps
 * synthetic evidence out of the tree. But the gate it enforces is only passable
 * once a result exists, so a tree with no way to record one is a tree that can
 * never clear its own debt. This is that path, and it is deliberately CLI-only —
 * it is not on the agent's tool allowlist and not on the MCP surface, so the
 * agent cannot reach it even by accident.
 *
 * Every result carries attribution. An unattributed result is indistinguishable
 * from a fabricated one, so `by` is required and blank is refused.
 */
import fs from "node:fs";
import path from "node:path";
import { Vault } from "./vault.js";
import { JUDGEMENTS_HEADING, RESULTS_HEADING, RETRACTION_HEADING, UNCOVERED_HEADING, VERDICTS, type Verdict } from "./headings.js";
import { formatVerdictLine } from "./verdicts.js";
import { compareReading, countedAgreesWithReading } from "./criteria.js";
import { barOf } from "../eval/evidence-debt.js";
import { isRetractedNode, retractionReason } from "./census.js";
import { isRung, type RungId } from "../knowledge/believability.js";

// The vocabulary is DEFINED in `headings.ts`, beside the heading it is written under,
// because the reader that scores an actor from a recorded verdict cannot import this
// module without a cycle (this one pulls in `Vault`, which pulls in the census, which
// reads the ledger). Re-exported so this file stays the place a reader looks for it.
export { VERDICTS, type Verdict };

export interface ResultFiling {
  /** Title of the AssumptionTest node the result belongs to. */
  test: string;
  verdict: Verdict;
  /** What happened, in the runner's words. */
  note: string;
  /** Who ran it — a person, a team, never the agent. */
  by: string;
  /**
   * What this run does NOT cover — the part of the threshold it left untested.
   * Required, because a result with no stated limit gets read as answering the
   * whole question, and the gap only ever surfaces if somebody happens to notice.
   */
  uncovered: string;
  /**
   * What was measured — "7 of 10", "19", "12%". With the bar the test fixed and
   * the evidence cited, this is what makes a result checkable rather than an
   * opinion. A result without it is recorded but does not open the gate.
   */
  reading?: string;
  /** Where the reading came from: the notes, the export, the dashboard. At least one, for the same reason. */
  cites?: readonly string[];
  /** Who or what the reading counted — "10 regulars who opted in". Optional for a person. */
  counted?: string;
  /** Optionally raise the test's rung to what the run actually produced. */
  evidence?: RungId;
  /** ISO date; defaults to today. */
  on?: string;
}

/** Append a result to an assumption test. Returns the line that was written. */
export function recordResult(vaultDir: string, filing: ResultFiling): string {
  if (!VERDICTS.includes(filing.verdict)) {
    throw new Error(`"${filing.verdict}" is not a verdict — use one of: ${VERDICTS.join(", ")}`);
  }
  const by = (filing.by ?? "").trim();
  if (!by) {
    throw new Error(
      "a result needs attribution — say who ran it. An unattributed result cannot be told apart from a fabricated one.",
    );
  }
  const note = (filing.note ?? "").trim();
  if (!note) throw new Error("a result needs a note — what happened when the test was run");
  const uncovered = (filing.uncovered ?? "").trim();
  if (!uncovered) {
    throw new Error(
      "a result needs a statement of what it does NOT cover — the part of the threshold this run left untested. " +
        "A result with no stated limit gets read as answering the whole question.",
    );
  }

  const dir = path.resolve(vaultDir);
  const vault = new Vault(dir);
  const node = vault.read(filing.test);
  if (node.layer !== "AssumptionTest") {
    throw new Error(`"${filing.test}" is a ${node.layer} — results are recorded on an AssumptionTest`);
  }

  const on = filing.on ?? new Date().toISOString().slice(0, 10);
  // The rung moves FIRST. A rung change reopens the test's verdicts
  // (`Vault.setEvidence`), and this result must be given against the version
  // that change produced, or it would be stale the moment it was written.
  if (filing.evidence) {
    if (!isRung(filing.evidence)) throw new Error(`"${filing.evidence}" is not on the believability ladder`);
    vault.setEvidence(filing.test, filing.evidence, `result recorded by ${by}`);
  }
  const current = vault.read(filing.test);
  const version = current.evidenceVersion ?? 0;
  const bar = barOf(current);
  const reading = (filing.reading ?? "").trim();
  const cites = (filing.cites ?? []).map((c) => c.trim().replace(/[;\[\]]/g, ",")).filter(Boolean);
  const counted = (filing.counted ?? "").trim();
  if (counted && reading) assertCountedAgrees(reading, counted);
  const line = `- ${formatVerdictLine({
    source: "person",
    on,
    verdict: filing.verdict,
    by,
    note,
    ...(reading ? { reading } : {}),
    ...(counted ? { counted } : {}),
    ...(reading && bar ? { bar } : {}),
    weighed: cites,
    ...(version > 0 ? { evidenceVersion: version } : {}),
  })}`;
  // grows the file under a single Results section, so earlier runs survive verbatim.
  // The heading travels as `appendUnderSection`'s own argument, which is the position
  // the content guard does not scan — that asymmetry IS this path's exclusivity, so
  // do not inline the heading into `line` (ost/headings.ts).
  // `human` for the same reason the heading may be named here at all: this path is
  // CLI-only, off every allowlist, and `by` is a person it required. The node's
  // authorship marker folds to `mixed` on an agent-created test, so a reader can
  // see that some of what they are reading is a person's finding.
  vault.appendUnderSection(filing.test, RESULTS_HEADING, line, "human");
  // One statement per result, in the same order, so a second run cannot ride on
  // the first run's limits — see computeCoverageDebt, which counts the pair.
  vault.appendUnderSection(filing.test, UNCOVERED_HEADING, `- ${on} (${filing.verdict}) — ${uncovered}`, "human");
  return line;
}

export interface JudgementFiling {
  /** Title of the AssumptionTest the judgement answers. */
  test: string;
  verdict: Verdict;
  /** Why the evidence does or does not meet the test's threshold, in the agent's words. */
  reasoning: string;
  /** What it weighed: evidence ids, node titles, or named sources. At least one. */
  weighed: readonly string[];
  /** What the evidence measures, in the bar's terms — "7 of 10". Required. */
  reading: string;
  /**
   * Who or what the reading counted — "10 regulars who opted in; how many came
   * in is not known". Required: a reading answers the bar only if it counts the
   * people the bar names, and nobody can check that unless it is written down.
   */
  counted: string;
  /**
   * Reports whose numbers do not line up with this reading or with each other.
   * Any at all, and the verdict must be `inconclusive`.
   */
  conflicts?: readonly string[];
  /** What the evidence does NOT settle — the part of the threshold left open. */
  uncovered: string;
  /** Who judged: always `agent` or `agent:<surface>`, stamped by the surface. */
  by: string;
  /** ISO date; defaults to today. */
  on?: string;
}

/**
 * Record the agent's reasoned verdict on a test — evidence-agnostic coverage's
 * decision step, made by reasoning rather than by a person running anything.
 *
 * It is kept apart from a person's result in every way a reader can check: its
 * own heading (`## Judgements`), its own verb (`judged by agent…`), the evidence
 * it weighed named on the line, and a statement of what it left open. A person's
 * verdict on the same test outranks it ({@link ./verdicts.ts}), and it opens the
 * build gate only where the operator has said so in `ost.config.yaml`.
 *
 * It is given against the test's current evidence version, so new evidence
 * reopens it like any other verdict.
 */
export function recordJudgement(vaultDir: string, filing: JudgementFiling): string {
  if (!VERDICTS.includes(filing.verdict)) {
    throw new Error(`"${filing.verdict}" is not a verdict — use one of: ${VERDICTS.join(", ")}`);
  }
  const by = (filing.by ?? "").trim();
  if (!/^agent(:[^\s()]+)?$/i.test(by)) {
    throw new Error(`a judgement is the agent's, and says so: "by" must be "agent" or "agent:<surface>", not "${by}"`);
  }
  const reasoning = (filing.reasoning ?? "").trim().replace(/\s+/g, " ");
  if (!reasoning) throw new Error("a judgement needs its reasoning — why the evidence does or does not meet the threshold");
  const weighed = (filing.weighed ?? []).map((w) => w.trim().replace(/[;\[\]]/g, ",")).filter(Boolean);
  if (weighed.length === 0) {
    throw new Error(
      "a judgement needs the evidence it weighed — name at least one record, node or source. " +
        "A verdict that cites nothing cannot be checked, and cannot be told apart from a guess.",
    );
  }
  const uncovered = (filing.uncovered ?? "").trim();
  if (!uncovered) {
    throw new Error(
      "a judgement needs a statement of what it does NOT settle — the part of the threshold the evidence leaves open.",
    );
  }
  const vault = new Vault(path.resolve(vaultDir));
  const node = vault.read(filing.test);
  if (node.layer !== "AssumptionTest") {
    throw new Error(`"${filing.test}" is a ${node.layer} — a verdict answers an AssumptionTest`);
  }
  // Criteria first. A verdict with no bar to pass or fail against is an opinion
  // whoever gives it, so the agent is refused one until the test has a bar —
  // which `ost_sharpen_test` gives it, in the open, before the judging.
  const bar = barOf(node);
  if (!bar) {
    throw new Error(
      `refusing to judge "${filing.test}": it has no fixed bar to pass or fail against. Give it one first with ` +
        "`ost_sharpen_test` — the claim, how it is measured, and the bar — then judge the evidence against it.",
    );
  }
  const reading = (filing.reading ?? "").trim();
  if (!reading) {
    throw new Error(
      `a judgement needs its reading — what the evidence measures, in the bar's terms (the bar is "${bar}"). ` +
        "A verdict without one cannot be checked against the bar.",
    );
  }
  const counted = (filing.counted ?? "").trim().replace(/\s+/g, " ");
  if (!counted) {
    throw new Error(
      `a judgement needs \`counted\` — who or what the reading counted ("10 regulars who opted in"). The bar is "${bar}": ` +
        "a reading answers it only if it counts the people the bar names, and nobody can check that unless it is written down.",
    );
  }
  assertCountedAgrees(reading, counted);
  // Reports that do not line up cannot be settled by picking one. The judge says
  // which numbers disagree; which is right is for the person who gave them.
  const conflicts = (filing.conflicts ?? []).map((c) => c.trim()).filter(Boolean);
  if (conflicts.length && filing.verdict !== "inconclusive") {
    throw new Error(
      `refusing to record "${filing.verdict}": you named ${conflicts.length} report(s) whose numbers do not line up (${conflicts.join("; ")}). ` +
        "Do not pick one count over another: say inconclusive, and ask the person who gave them which is right — their `ost-agent result` settles it.",
    );
  }
  // Where the reading and the bar are both plain quantities the comparison is
  // arithmetic, and a verdict that disagrees with it is refused rather than
  // recorded: that is a mistake, not a judgement.
  const cmp = compareReading(bar, reading);
  if (
    (cmp === "meets" && filing.verdict === "refuted") ||
    (cmp === "misses" && filing.verdict === "supported")
  ) {
    throw new Error(
      `refusing to record "${filing.verdict}": the reading "${reading}" ${cmp === "meets" ? "meets" : "misses"} the bar "${bar}". ` +
        "If the evidence leaves the question open for another reason, say inconclusive and why.",
    );
  }
  const on = filing.on ?? new Date().toISOString().slice(0, 10);
  const version = node.evidenceVersion ?? 0;
  const line = `- ${formatVerdictLine({
    source: "agent",
    on,
    verdict: filing.verdict,
    by,
    note: reasoning,
    reading,
    counted,
    bar,
    ...(conflicts.length ? { conflicts } : {}),
    weighed,
    ...(version > 0 ? { evidenceVersion: version } : {}),
  })}`;
  vault.appendUnderSection(filing.test, JUDGEMENTS_HEADING, line, "machine");
  vault.appendUnderSection(filing.test, UNCOVERED_HEADING, `- ${on} (judged ${filing.verdict}) — ${uncovered}`, "machine");
  return line;
}

/** Refuse a reading whose own denominator is not among the numbers `counted` names. */
function assertCountedAgrees(reading: string, counted: string): void {
  const c = countedAgreesWithReading(reading, counted);
  if (c.agrees) return;
  throw new Error(
    `the reading "${reading}" counts ${c.readingOf}, but \`counted\` ("${counted}") names ${c.named.join(", ")}. ` +
      "Say who the reading's denominator is, so a reader can check it against the bar — or correct the reading.",
  );
}

export interface PromotionFiling {
  /** Title of the node being promoted. */
  node: string;
  /** Who promoted it — a person, never the agent. */
  by: string;
  /** The evidence that earned it. */
  why: string;
}

/**
 * Promote a node to `validated` — the human half of B2.
 *
 * `validated` is the one status that clears an evidence gate on the strength of
 * the claim alone (`hasRecordedResult` returns true for it), so it is not on the
 * agent's tool surface at all. That refusal needs a way out or it is a wedge, and
 * this is it: CLI-only, beside `recordResult`, under the same attribution rules,
 * for the same reason — an unattributed promotion cannot be told apart from a
 * fabricated one.
 *
 * Deliberately NOT gated on a recorded result. `hasRecordedResult` is the
 * predicate this path exists to protect; making the human's only route depend on
 * it would be circular, and Opportunities have no results beneath them at all.
 * The human is the authority here; the mechanism only records who they were.
 */
export function promoteNode(vaultDir: string, filing: PromotionFiling): string {
  const by = (filing.by ?? "").trim();
  if (!by) {
    throw new Error(
      "a promotion needs attribution — say who promoted it. An unattributed promotion cannot be told apart from a fabricated one.",
    );
  }
  const why = (filing.why ?? "").trim();
  if (!why) {
    throw new Error("a promotion needs a reason — what evidence earned it. 'validated' with no stated basis is a byline.");
  }
  const vault = new Vault(path.resolve(vaultDir));
  return vault.promoteToValidated(filing.node, by, why);
}

export interface RetractionFiling {
  /** Title of the node being retracted. */
  node: string;
  /** Who retracted it — a person, never the agent. */
  by: string;
  /** Why it is being taken out of the live tree. */
  why: string;
  /** ISO date; defaults to today. */
  on?: string;
}

/**
 * Retract a node — the way back that append-only never had.
 *
 * Nothing is deleted. The file stays, its history stays, and the retraction goes
 * on the end of it saying who took it out and why; what changes is that
 * `Vault.readTreeCensus` stops returning it as a node, so every count, scan,
 * gate, rollup and sweep in the product stops carrying it. The record is
 * complete and the live tree is correct, which is the pair no other mechanism
 * here gives you at once — `deferred` keeps the node in every gate, and
 * `archive/` needs a shell.
 *
 * **CLI-only, and that is the entire safety argument.** A retraction is total,
 * so an agent that could write one could take any node — with its dangling link,
 * its unearned rung, its self-validation contradiction — out of the tree the
 * invariants run over. `## Retraction` is therefore a reserved heading refused at
 * the vault's write funnel, and this function reaches it the one way nothing on
 * the tool surface can: by naming the heading in `appendUnderSection`'s own
 * argument, the position the content guard does not scan. Same asymmetry as
 * {@link recordResult}, applied to a stronger claim.
 *
 * Two refusals, each a way retraction destroys rather than supersedes:
 *   - the Outcome is never retracted; a tree with no root is not a smaller tree,
 *     it is an unreadable one (`single-outcome` reddens every command at once)
 *   - a node already retracted is not retracted twice; the second call is either
 *     a mistake or a second author who could not see the first, and both are
 *     better served by being shown the retraction that already stands
 */
export function retractNode(vaultDir: string, filing: RetractionFiling): string {
  const by = (filing.by ?? "").trim();
  if (!by) {
    throw new Error(
      "a retraction needs attribution — say who retracted it. An unattributed retraction cannot be told apart from a fabricated one.",
    );
  }
  const why = (filing.why ?? "").trim();
  if (!why) {
    throw new Error(
      "a retraction needs a reason — why this node is coming out of the live tree. It is the only thing a reader who finds the file later will have.",
    );
  }

  const vault = new Vault(path.resolve(vaultDir));
  const node = vault.read(filing.node);
  if (node.layer === "Outcome") {
    throw new Error(
      `refusing to retract the Outcome node "${filing.node}" — every command reads the tree through its root, ` +
        `so a vault with none does not report a smaller tree, it reports a broken one. Retract what hangs beneath it.`,
    );
  }
  if (isRetractedNode(node)) {
    throw new Error(
      `"${filing.node}" is already retracted (${retractionReason(node)}). Nothing to do — it is in no count, scan or gate.`,
    );
  }

  const on = filing.on ?? new Date().toISOString().slice(0, 10);
  const line = `- ${on} **retracted** (by ${by}) — ${why}`;
  // The heading travels as `appendUnderSection`'s own argument — the position the
  // content guard does not scan — which IS this path's exclusivity. Do not inline
  // it into `line` (ost/headings.ts).
  vault.appendUnderSection(filing.node, RETRACTION_HEADING, line, "human");
  return line;
}

/** True when the vault directory looks like a vault (used for friendlier CLI errors). */
export function isVault(dir: string): boolean {
  return fs.existsSync(path.join(path.resolve(dir), "ost.config.yaml"));
}
