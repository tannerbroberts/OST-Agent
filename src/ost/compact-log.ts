/**
 * Collapse runs of identical observations in an `## Instrument Log`.
 *
 * Before `verify` learned to skip a repeat, the build loop appended a dated line
 * every hour for every test still waiting on a spec. By 2026-12-27 that had left
 * 37 nodes in the meta vault carrying 24,630 lines that said nothing the line
 * before them had not, eight of them at 580 to 690 KB. This is the one-time
 * cleanup, run by the operator through `scripts/compact-instrument-logs.ts`.
 *
 * It is a rewrite of an append-only log, so it keeps every fact the log held:
 *
 * - **One line per run of identical results.** The first line of each run stays
 *   byte-for-byte, so its date is still when that answer was first seen, and it
 *   gains a note saying how many more times it was seen and the date of the last.
 *   Only adjacent repeats collapse: an answer that changed and changed back stays
 *   three lines, because the change is the fact.
 * - **Nothing outside the log moves.** Frontmatter, prose and every other section
 *   are returned exactly as they were.
 * - **A node with a re-arm ruling is left alone.** `withheldObservations` drops
 *   the first N observation lines of a command by count, so collapsing lines
 *   under one would change which runs are withheld. Those nodes are reported, not
 *   touched.
 */
import { INSTRUMENT_LOG_HEADING } from "./headings.js";
import { observationKey, REPEAT_NOTE } from "./instrument.js";

export interface CompactResult {
  /** The node file's new text; identical to the input when nothing changed. */
  text: string;
  /** Lines removed. */
  removed: number;
  /** Set when the node was left alone on purpose, with the reason. */
  skipped?: string;
}

const DATED = /^- (\d{4}-\d{2}-\d{2}) /;

/** Compact one node file's text. Pure: reads nothing, writes nothing. */
export function compactInstrumentLog(text: string): CompactResult {
  if (/\[re-arm: \d+ observation\(s\) withheld/.test(text)) {
    return { text, removed: 0, skipped: "carries a re-arm ruling that withholds observations by count" };
  }
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase().startsWith(INSTRUMENT_LOG_HEADING.toLowerCase()));
  if (start === -1) return { text, removed: 0 };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }

  const out: string[] = [];
  let removed = 0;
  // The kept line of the current run, its index in `out`, and how many it stands for.
  let head: { index: number; key: string; extra: number; last: string; base: number } | undefined;
  const close = () => {
    if (head && head.extra > 0) {
      out[head.index] = `${out[head.index].replace(/\s+$/, "").replace(REPEAT_NOTE, "")} [repeated ${head.base + head.extra} more time(s) through ${head.last}]`;
    }
    head = undefined;
  };

  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    const dated = DATED.exec(line.trim());
    if (!dated) {
      // A blank line or prose inside the log ends a run; it is kept as it was.
      close();
      out.push(line);
      continue;
    }
    const key = observationKey(line);
    if (head && head.key === key) {
      head.extra += 1 + priorRepeats(line);
      head.last = laterDate(head.last, lastSeen(line, dated[1]));
      removed++;
      continue;
    }
    close();
    out.push(line);
    head = { index: out.length - 1, key, extra: 0, last: lastSeen(line, dated[1]), base: priorRepeats(line) };
  }
  close();

  if (removed === 0) return { text, removed: 0 };
  return { text: [...lines.slice(0, start + 1), ...out, ...lines.slice(end)].join("\n"), removed };
}

/** How many repeats a line already stands for, from an earlier compaction. */
function priorRepeats(line: string): number {
  return Number(/\[repeated (\d+) more time\(s\)/.exec(line)?.[1] ?? 0);
}

/** The last date a line stands for: its compaction note's, else its own. */
function lastSeen(line: string, own: string): string {
  return /through (\d{4}-\d{2}-\d{2})\]\s*$/.exec(line)?.[1] ?? own;
}

function laterDate(a: string, b: string): string {
  return a > b ? a : b;
}
