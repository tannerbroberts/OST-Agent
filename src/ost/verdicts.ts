/**
 * Verdicts — what a test's answer is, who gave it, and whether it still stands.
 *
 * A test can be answered by any kind of evidence: a command's exit code, a
 * person's interview notes, a survey export, a number off a dashboard. What the
 * tree records is the VERDICT on the test's threshold — `supported`, `refuted` or
 * `inconclusive` — and there are two writers of one:
 *
 * - **a person**, under `## Results`, through `ost-agent result` (CLI-only);
 * - **the agent**, under `## Judgements`, through `ost_judge_test`, which demands
 *   the verdict, the reasoning, and the evidence it weighed.
 *
 * Both are one line in one shape, so a reader (human or model) learns one form:
 *
 *     - 2026-12-28 **supported** (ran by Tanner) — 8 of 10 parents said yes
 *     - 2026-12-28 **refuted** (judged by agent:attended) — only 2 of 9 replies … [weighed: INBOX:survey.md; Parents ask teachers first]
 *
 * **Only a line in that shape is a verdict.** A free-form `## Results` block —
 * "Verdict: threshold met", no verdict word, no attribution — used to clear the
 * evidence gate just by existing (a cold agent with no plugin wrote exactly that
 * on 2026-12-28 and `ost-agent gate` said CLEARED). It is now reported by name as
 * malformed and counts for nothing.
 *
 * **A person's verdict outranks the agent's.** Where both exist, the person's is
 * the test's answer; the agent's stays on the record as its reasoning.
 *
 * This module imports nothing that imports the vault, so every reader — the
 * evidence debt, the gate, the census — can use it without a cycle.
 */
import type { OstNode } from "./node.js";
import { entriesUnder, HISTORY_HEADING, JUDGEMENTS_HEADING, RESULTS_HEADING, VERDICTS, type Verdict } from "./headings.js";

/** Who gave a verdict: a person (`## Results`) or the agent (`## Judgements`). */
export type VerdictSource = "person" | "agent";

export interface VerdictEntry {
  source: VerdictSource;
  /** ISO day the verdict was recorded. */
  on: string;
  verdict: Verdict;
  /** Who: a person's name, or `agent:<surface>`. */
  by: string;
  /** What happened (a person) or why (the agent). */
  note: string;
  /** The evidence the verdict rests on, as named in the line (`[weighed: …]`). */
  weighed: string[];
  /** What was measured, in the line's own words (`[reading: 7 of 10]`). */
  reading?: string;
  /** The test's bar as it stood when the verdict was given (`[bar: at least 6 of 10]`). */
  bar?: string;
  /**
   * Who or what the reading counted (`[counted: 10 regulars who opted in]`), so a
   * reader can check it against the people the bar names. A reading over the
   * wrong people answers a different question (2026-12-29 cold-agent run).
   */
  counted?: string;
  /**
   * Reports whose numbers do not line up with the reading or with each other
   * (`[conflicts: …]`). A verdict naming any is `inconclusive` by construction:
   * which count is right is a person's to say, not the judge's to pick.
   */
  conflicts?: string[];
  /**
   * The test's evidence version this verdict was given against, when the line
   * says. Absent on lines written before versions existed.
   */
  evidenceVersion?: number;
}

const LINE =
  /^(\d{4}-\d{2}-\d{2}) \*\*([a-z]+)\*\* \((ran|judged) by (.+?)(?:, evidence v(\d+))?\) — (.+)$/;
/** A trailing `[key: value]` — the structured parts of a verdict, read from the end. */
const TRAILER = /\s\[(weighed|reading|bar|counted|conflicts): ([^\]]+)\]$/;

/** Parse one list entry (without its leading `- `). Null when it is not a verdict line. */
export function parseVerdictLine(entry: string, source: VerdictSource): VerdictEntry | null {
  const m = LINE.exec(entry.trim());
  if (!m) return null;
  const [, on, word, verb, by, version, rest] = m;
  if (!(VERDICTS as readonly string[]).includes(word)) return null;
  // The verb has to match the section: a "judged by" line under `## Results`
  // is the agent's verdict filed as a person's, and is not one.
  if ((verb === "ran") !== (source === "person")) return null;
  let note = rest.trim();
  let weighed: string[] = [];
  let reading: string | undefined;
  let bar: string | undefined;
  let counted: string | undefined;
  let conflicts: string[] | undefined;
  const list = (x: string) => x.split(";").map((y) => y.trim()).filter(Boolean);
  for (let t = TRAILER.exec(note); t; t = TRAILER.exec(note)) {
    if (t[1] === "weighed") weighed = list(t[2]);
    else if (t[1] === "conflicts") conflicts = list(t[2]);
    else if (t[1] === "reading") reading = t[2].trim();
    else if (t[1] === "counted") counted = t[2].trim();
    else bar = t[2].trim();
    note = note.slice(0, t.index).trim();
  }
  if (!note || !by.trim()) return null;
  if (source === "agent" && weighed.length === 0) return null;
  return {
    source,
    on,
    verdict: word as Verdict,
    by: by.trim(),
    note,
    weighed,
    ...(reading ? { reading } : {}),
    ...(bar ? { bar } : {}),
    ...(counted ? { counted } : {}),
    ...(conflicts && conflicts.length ? { conflicts } : {}),
    ...(version !== undefined ? { evidenceVersion: Number(version) } : {}),
  };
}

/** Format one verdict line (without its leading `- `). The inverse of {@link parseVerdictLine}. */
export function formatVerdictLine(
  v: Omit<VerdictEntry, "weighed" | "conflicts"> & { weighed?: readonly string[]; conflicts?: readonly string[] },
): string {
  const verb = v.source === "person" ? "ran" : "judged";
  const version = v.evidenceVersion !== undefined ? `, evidence v${v.evidenceVersion}` : "";
  const clean = (x: string) => x.replace(/[\[\]\n]/g, " ").replace(/\s+/g, " ").trim();
  const reading = v.reading ? ` [reading: ${clean(v.reading)}]` : "";
  const counted = v.counted ? ` [counted: ${clean(v.counted)}]` : "";
  const bar = v.bar ? ` [bar: ${clean(v.bar)}]` : "";
  const list = (xs?: readonly string[]) => (xs ?? []).map((x) => clean(x).replace(/;/g, ",")).filter(Boolean);
  const conflicts = list(v.conflicts).length ? ` [conflicts: ${list(v.conflicts).join("; ")}]` : "";
  const weighed = v.weighed && v.weighed.length ? ` [weighed: ${v.weighed.map(clean).join("; ")}]` : "";
  return `${v.on} **${v.verdict}** (${verb} by ${v.by}${version}) — ${v.note}${reading}${counted}${bar}${conflicts}${weighed}`;
}

export interface VerdictRecord {
  /** Every well-formed verdict, people's first then the agent's, each in written order. */
  entries: VerdictEntry[];
  /** Entries under `## Results` or `## Judgements` that are not in the verdict shape. */
  malformed: string[];
}

/** Every verdict recorded on a node, and every entry that only looks like one. */
export function readVerdicts(node: OstNode): VerdictRecord {
  const body = node.body ?? "";
  const entries: VerdictEntry[] = [];
  const malformed: string[] = [];
  for (const [heading, source] of [
    [RESULTS_HEADING, "person"],
    [JUDGEMENTS_HEADING, "agent"],
  ] as const) {
    for (const raw of entriesUnder(body, heading)) {
      const parsed = parseVerdictLine(raw, source);
      if (parsed) entries.push(parsed);
      else malformed.push(raw);
    }
  }
  return { entries, malformed };
}

/** The test's evidence version, as its frontmatter records it (0 when never bumped). */
export function evidenceVersionOf(node: OstNode): number {
  return node.evidenceVersion ?? 0;
}

/**
 * Has this verdict seen all the evidence the test now rests on?
 *
 * A verdict is given against the evidence version it names. When new evidence
 * lands on the test or its assumption, the version goes up (see
 * `Vault.reopenTests`) and every verdict given against an older one is stale:
 * it stays on the record, and it stops counting until someone reconsiders.
 * A line with no version predates versions and counts as having seen version 0.
 */
export function isCurrent(entry: VerdictEntry, node: OstNode): boolean {
  return (entry.evidenceVersion ?? 0) >= evidenceVersionOf(node);
}

/**
 * The test's answer right now: the latest current verdict from a person, or
 * failing that the latest current judgement from the agent. Null when nothing
 * current has been recorded.
 */
export function currentVerdict(node: OstNode): VerdictEntry | null {
  const current = readVerdicts(node).entries.filter((e) => isCurrent(e, node));
  const person = current.filter((e) => e.source === "person");
  if (person.length) return person[person.length - 1];
  const agent = current.filter((e) => e.source === "agent");
  return agent.length ? agent[agent.length - 1] : null;
}

/**
 * Verdicts that new evidence has overtaken and nothing current has replaced —
 * the test's reconsideration debt. Empty when the test has a current verdict.
 */
export function staleVerdicts(node: OstNode): VerdictEntry[] {
  if (currentVerdict(node)) return [];
  return readVerdicts(node).entries.filter((e) => !isCurrent(e, node));
}

/**
 * Was this node's `validated` status granted by a person, on the record?
 *
 * `ost-agent promote` writes `status: <prev> → validated (promoted by <who>) — <why>`
 * into `## History`. A `status: validated` with no such line is a hand edit (or
 * an agent writing the file directly) and is not a promotion.
 */
export function promotionRecorded(node: OstNode): boolean {
  return entriesUnder(node.body ?? "", HISTORY_HEADING).some((l) => /→ validated \(promoted by [^)]+\)/.test(l));
}
