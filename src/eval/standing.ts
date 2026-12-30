/**
 * Standing — when small contrary results pile up beneath a big decision.
 *
 * A verdict answers one test. Nothing about one test says whether the Solution,
 * Assumption or Opportunity above it still deserves its place: a solution can
 * clear its gate on its first supported test and then collect three refuted and
 * two inconclusive ones beneath it, each too small to matter on its own, and the
 * tree would go on reading it as the plan. The operator asked for exactly this
 * failure to be closed (2026-12-29): the tree must be able to back off a major
 * initiative when minor evidence accumulates in its children.
 *
 * So the count is kept. For every Opportunity, Solution and Assumption, the tests
 * anywhere beneath it whose current answer is `refuted` or `inconclusive` are
 * counted, and so is every piece of evidence attached to it or beneath it as
 * contradicting (`ost_add_evidence` with `bears: contradicts`) — bad reports
 * count on their own, even where the only test measured something else, but
 * one report counts once ({@link contraryBeneath}). Once {@link STANDING_THRESHOLD} or more have piled up, and more than
 * the last review of that node saw, the node's standing is open: it is listed in
 * `ost_next_work`'s `standingToReconsider`, which blocks `done`, and a Solution
 * in that state does not clear its build gate. It closes only when someone
 * reviews the node with `ost_review_standing` — keep it, revise it, or drop it —
 * citing every contrary result they weighed. The review records how many it saw,
 * so the next contrary result beneath re-opens it: the count never resets to
 * zero by being waved off once.
 *
 * Reviews live under `## Standing`, a reserved heading: a line there is what
 * closes the question, so prose must not be able to forge one.
 */
import type { OstNode } from "../ost/node.js";
import { STANDING_HEADING } from "../ost/headings.js";
import type { Vault } from "../ost/vault.js";
import { answerOf } from "./evidence-debt.js";
import { contradictingEvidence } from "../ost/evidence-lines.js";

export { STANDING_HEADING };

/** How many contrary results beneath a node open its standing. */
export const STANDING_THRESHOLD = 2;

export const STANDING_DECISIONS = ["keep", "revise", "drop"] as const;
export type StandingDecision = (typeof STANDING_DECISIONS)[number];

/** The layers whose standing is reviewed: everything between the Outcome and the tests. */
export const STANDING_LAYERS: readonly OstNode["layer"][] = ["Opportunity", "Solution", "Assumption"];

export interface StandingReview {
  on: string;
  decision: StandingDecision;
  by: string;
  note: string;
  /** How many contrary results beneath the node the review saw. */
  contrary: number;
  weighed: string[];
}

const LINE = /^-?\s*(\d{4}-\d{2}-\d{2})\s+\*\*(keep|revise|drop)\*\*\s+\(reviewed by ([^)]+)\)\s+\u2014\s+(.*?)\s*\[contrary: (\d+)\]\s*(?:\[weighed: ([^\]]*)\])?\s*$/i;

export function formatStandingLine(r: StandingReview): string {
  const clean = (s: string) => s.replace(/[\[\]\n]/g, " ").replace(/\s+/g, " ").trim();
  return (
    `- ${r.on} **${r.decision}** (reviewed by ${r.by}) \u2014 ${clean(r.note)} [contrary: ${r.contrary}]` +
    (r.weighed.length ? ` [weighed: ${r.weighed.map((w) => clean(w).replace(/;/g, ",")).join("; ")}]` : "")
  );
}

export function parseStandingLine(line: string): StandingReview | null {
  const m = LINE.exec(line.trim());
  if (!m) return null;
  return {
    on: m[1],
    decision: m[2].toLowerCase() as StandingDecision,
    by: m[3].trim(),
    note: m[4].trim(),
    contrary: Number(m[5]),
    weighed: m[6] ? m[6].split(";").map((s) => s.trim()).filter(Boolean) : [],
  };
}

/** Every standing review recorded on a node, oldest first. */
export function readStanding(node: OstNode): StandingReview[] {
  const out: StandingReview[] = [];
  let inside = false;
  for (const raw of node.body.split("\n")) {
    if (/^##\s/.test(raw)) {
      inside = raw.trim().toLowerCase() === STANDING_HEADING.toLowerCase();
      continue;
    }
    if (!inside) continue;
    const r = parseStandingLine(raw);
    if (r) out.push(r);
  }
  return out;
}

/** The contrary count the node's latest review saw; 0 if never reviewed. */
export function lastReviewedCount(node: OstNode): number {
  const all = readStanding(node);
  return all.length ? all[all.length - 1].contrary : 0;
}

/** A test whose current answer goes against its assumption. */
export function isContrary(test: OstNode): boolean {
  if (test.layer !== "AssumptionTest" || test.status === "deferred") return false;
  const a = answerOf(test);
  return !!a && (a.verdict === "refuted" || a.verdict === "inconclusive");
}

/** Lower-case words only, so the same report written with other punctuation still matches. */
function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Is this evidence line the same report as one of a verdict's cites? Equal once
 * normalised, or one contains the other as whole words where the shorter is long
 * enough to name a report rather than a word ("INBOX:2026-12-29-week-one.md"
 * inside "INBOX:2026-12-29-week-one.md, Tanner's count").
 */
export function sameReport(evidence: string, cites: readonly string[]): boolean {
  const e = norm(evidence);
  if (!e) return false;
  return cites.some((c) => {
    const k = norm(c);
    if (!k) return false;
    if (k === e) return true;
    const [short, long] = k.length <= e.length ? [k, e] : [e, k];
    return short.length >= 12 && ` ${long} `.includes(` ${short} `);
  });
}

/**
 * For every node, the contrary items anywhere beneath it (itself included, for
 * a test): contrary tests by title, contradicting evidence as it was attached.
 *
 * **One report counts once** (2026-12-29 cold-agent run: a report recorded both
 * as a test's refuted verdict and as contradicting evidence tripped the
 * two-item rule on its own). So contradicting evidence is folded into a
 * contrary test it is the same report as: evidence attached to a test whose own
 * answer is contrary is part of that answer, and evidence anywhere beneath a
 * node that a contrary test's verdict cites in `weighed` is counted with that
 * test, not beside it. Evidence beside a test that still passes counts on its
 * own: the bar may measure the wrong thing.
 *
 * One memoised walk, so a large tree costs one pass over its edges rather than
 * one walk per node.
 */
export function contraryBeneath(tree: readonly OstNode[]): Map<string, string[]> {
  const index = new Map(tree.map((n) => [n.title, n]));
  // The reports each contrary test's current answer rests on.
  const citesOf = new Map<string, string[]>();
  for (const n of tree) {
    if (!isContrary(n)) continue;
    const a = answerOf(n);
    citesOf.set(n.title, a ? a.weighed : []);
  }
  const memo = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const walk = (title: string): Set<string> => {
    const hit = memo.get(title);
    if (hit) return hit;
    const node = index.get(title);
    const out = new Set<string>();
    if (!node || visiting.has(title)) return out;
    visiting.add(title);
    if (isContrary(node)) out.add(node.title);
    // A deferred branch has been dropped; what lies under it no longer bears on
    // the nodes above.
    if (node.status !== "deferred") {
      // Evidence attached as contradicting counts on its own, whatever the tests
      // say: a test can keep passing a bar that measures the wrong thing while
      // the reports that the idea is not working pile up beside it.
      // On a test that is itself contrary, its contradicting evidence is part
      // of that answer — the verdict was given with it in view — not a second item.
      if (!isContrary(node)) for (const e of contradictingEvidence(node)) out.add(e);
      for (const child of node.links) for (const t of walk(child)) out.add(t);
    }
    visiting.delete(title);
    memo.set(title, out);
    return out;
  };
  const result = new Map<string, string[]>();
  for (const n of tree) result.set(n.title, onceEach(walk(n.title), citesOf));
  return result;
}

/** Drop evidence items that a contrary test in the same set already counts. */
function onceEach(items: Set<string>, citesOf: ReadonlyMap<string, readonly string[]>): string[] {
  const tests = [...items].filter((i) => citesOf.has(i));
  const cites = tests.flatMap((t) => citesOf.get(t) ?? []);
  return [...items].filter((i) => citesOf.has(i) || !sameReport(i, cites)).sort();
}

export interface OpenStanding {
  title: string;
  layer: OstNode["layer"];
  /** The contrary tests beneath it, by title. */
  contrary: string[];
  /** How many the last review saw. */
  reviewed: number;
}

/**
 * Nodes whose standing is open: enough contrary results beneath them, and more
 * than their last review saw. Deferred (dropped) nodes are not asked again.
 */
export function openStandings(tree: readonly OstNode[]): OpenStanding[] {
  const beneath = contraryBeneath(tree);
  const live = liveNodes(tree);
  const out: OpenStanding[] = [];
  for (const n of tree) {
    if (!STANDING_LAYERS.includes(n.layer) || !live.has(n.title)) continue;
    const contrary = beneath.get(n.title) ?? [];
    const reviewed = lastReviewedCount(n);
    if (contrary.length >= STANDING_THRESHOLD && contrary.length > reviewed) {
      out.push({ title: n.title, layer: n.layer, contrary, reviewed });
    }
  }
  return out;
}

export interface StandingFiling {
  node: string;
  decision: StandingDecision;
  reasoning: string;
  weighed: string[];
  by: string;
  on?: string;
}

/**
 * Record a review of a node's standing. Refused unless it names every contrary
 * result beneath the node: a review that skipped one has not weighed what it is
 * closing. `drop` also defers the node, which takes its branch out of the counts
 * above it. `tree` is the caller's current read of the vault, so this module
 * reads no nodes of its own (the retraction-consumer census counts readers).
 */
export function recordStandingReview(
  vault: Vault,
  filing: StandingFiling,
  tree: readonly OstNode[],
): { line: string; contrary: string[] } {
  if (!(STANDING_DECISIONS as readonly string[]).includes(filing.decision)) {
    throw new Error(`"${filing.decision}" is not a standing decision — use one of: ${STANDING_DECISIONS.join(", ")}`);
  }
  const reasoning = (filing.reasoning ?? "").trim();
  if (!reasoning) throw new Error("a standing review needs its reasoning — why the node keeps, changes or loses its place");
  const node = vault.read(filing.node);
  if (!STANDING_LAYERS.includes(node.layer)) {
    throw new Error(`"${filing.node}" is a ${node.layer} — standing is reviewed on an Opportunity, a Solution or an Assumption`);
  }
  const weighed = (filing.weighed ?? []).map((w) => w.trim()).filter(Boolean);
  if (weighed.length === 0) throw new Error("a standing review needs the results it weighed — name at least one");
  const contrary = contraryBeneath(tree).get(node.title) ?? [];
  const lower = weighed.map((w) => w.toLowerCase());
  const missed = contrary.filter((t) => !lower.some((w) => w.includes(t.toLowerCase())));
  if (missed.length) {
    throw new Error(
      `refusing the review of "${filing.node}": it does not name ${missed.length} contrary result(s) or contradicting evidence beneath it — ` +
        `${missed.join("; ")}. Read each and name it in \`weighed\` (a test by its title, evidence as it was attached); a review closes only what it weighed.`,
    );
  }
  const on = filing.on ?? new Date().toISOString().slice(0, 10);
  const line = formatStandingLine({ on, decision: filing.decision, by: filing.by, note: reasoning, contrary: contrary.length, weighed });
  vault.appendUnderSection(node.title, STANDING_HEADING, line, "machine");
  if (filing.decision === "drop" && node.status !== "deferred") {
    vault.setStatus(node.title, "deferred", `dropped on review of its standing (${contrary.length} contrary result(s) beneath it)`);
  }
  return { line, contrary };
}

/**
 * Nodes still in play: reachable from a root (a node nothing links to) without
 * passing through a deferred node. A dropped Solution takes the Assumptions
 * beneath it out of play with it, so they are not asked about again.
 */
function liveNodes(tree: readonly OstNode[]): Set<string> {
  const index = new Map(tree.map((n) => [n.title, n]));
  const hasParent = new Set<string>();
  for (const n of tree) for (const c of n.links) hasParent.add(c);
  const live = new Set<string>();
  const stack = tree.filter((n) => !hasParent.has(n.title) && n.status !== "deferred").map((n) => n.title);
  while (stack.length) {
    const t = stack.pop()!;
    if (live.has(t)) continue;
    const node = index.get(t);
    if (!node || node.status === "deferred") continue;
    live.add(t);
    for (const c of node.links) if (!live.has(c)) stack.push(c);
  }
  return live;
}
