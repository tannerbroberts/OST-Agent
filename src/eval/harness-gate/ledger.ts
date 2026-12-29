/**
 * The score ledger — one JSON line per scored run, append-only.
 *
 * Every record names the harness version it scored, so a score can never be
 * read against a harness it did not measure. Which split a record belongs to is
 * NOT stored: it is recomputed from the group every time it is read, so a record
 * cannot claim to be held-out (or dev) by saying so.
 *
 * Append-only is checked, not hoped for: {@link appendOnlyViolations} compares
 * the ledger before and after a change and names any line that was edited,
 * removed or reordered. A ledger whose history can be rewritten is a ledger in
 * which a failing comparison can be made to pass.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { z } from "zod";

/**
 * The id a group or task is recorded under. The ledger is committed to a public
 * repository, and the groups are the user's own projects, so names never go in:
 * `g-` / `t-` and twelve hex digits of a hash of the name. An id that is already
 * in that form is kept, so ids can be passed around and recorded again.
 */
export function opaqueId(kind: "group" | "task", name: string): string {
  const prefix = kind === "group" ? "g-" : "t-";
  if (new RegExp(`^${prefix}[0-9a-f]{12}$`).test(name)) return name;
  return prefix + crypto.createHash("sha256").update(`ost-agent-${kind}:${name}`).digest("hex").slice(0, 12);
}

export const ScoreRecordSchema = z
  .object({
    /** ISO time the run finished. */
    ts: z.string().min(1),
    /** The harness version that ran (see version.ts). */
    harness: z.string().regex(/^h-[0-9a-f]{12}$/),
    /** The metric name; the gate refuses to mix metrics. */
    metric: z.string().min(1),
    /** The project or instance the task came from — the unit of the split. */
    group: z.string().min(1),
    /** The task within the group: a frozen starting state, run the same way each time. */
    task: z.string().min(1),
    /** The score this run earned on the metric. */
    score: z.number().finite(),
    /** Who or what ran the evaluation. Recorded, never trusted for anything. */
    by: z.string().min(1).optional(),
    /** The commit that was checked out, when known. */
    commit: z.string().optional(),
  })
  .strict();

export type ScoreRecord = z.infer<typeof ScoreRecordSchema>;

export interface LedgerReadout {
  readonly records: ScoreRecord[];
  /** Lines that did not parse, by 1-based line number. A ledger with any is unreadable. */
  readonly bad: { readonly line: number; readonly reason: string }[];
}

export function parseLedger(text: string): LedgerReadout {
  const records: ScoreRecord[] = [];
  const bad: { line: number; reason: string }[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (err) {
      bad.push({ line: i + 1, reason: `not JSON: ${(err as Error).message}` });
      return;
    }
    const parsed = ScoreRecordSchema.safeParse(json);
    if (parsed.success) records.push(parsed.data);
    else bad.push({ line: i + 1, reason: parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ") });
  });
  return { records, bad };
}

export function readLedger(file: string): LedgerReadout {
  return parseLedger(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
}

export function appendRecord(file: string, record: ScoreRecord): void {
  const valid = ScoreRecordSchema.parse(record);
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(file, `${sep}${JSON.stringify(valid)}\n`);
}

/**
 * Every way `after` fails to be `before` with lines added at the end. Empty
 * means the change was a pure append.
 */
export function appendOnlyViolations(before: string, after: string): string[] {
  const a = before.split("\n").filter((l) => l.trim() !== "");
  const b = after.split("\n").filter((l) => l.trim() !== "");
  const problems: string[] = [];
  if (b.length < a.length) problems.push(`ledger shrank from ${a.length} to ${b.length} records`);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) problems.push(`record ${i + 1} was changed (append-only ledger: add new lines at the end instead)`);
  }
  return problems;
}
