/**
 * Sealed telemetry: records an improvement pass can read but cannot quietly rewrite.
 *
 * **The threat this answers.** OST-Agent improves itself. A build pass is granted
 * `Bash,Edit,Write` against this repository (`examples/automation/build-pass.sh`), and
 * the work it is asked to do is "make the product better" — measured, increasingly, by
 * telemetry the product's *other* instances recorded while doing real work for other
 * goals. A worker that can edit those records, or the code that scores them, can move
 * the number without moving the product. Nothing has to be malicious for that to
 * happen: a pass under pressure to clear a red instrument finds that the cheapest
 * change is to the instrument's input, and the report reads green.
 *
 * **What this module can and cannot do, said plainly.** Every process on the operator's
 * machine runs as the same account, so no file this code writes is unwritable by a
 * process that account starts. Prevention therefore lives elsewhere — the build pass
 * denies its worker `Edit`/`Write` on the declared telemetry roots, and `ost-agent ship`
 * refuses a branch that touches the protected repository paths in
 * `telemetry-guard.json`. What lives here is the other half, *detection*, and it is
 * built so the detection does not depend on the worker's cooperation:
 *
 *   1. {@link appendSealed} writes hash-chained JSONL. Each line carries its sequence
 *      number, the previous line's hash and its own, so an edit, a deletion or a
 *      reordering anywhere in the file breaks the chain at that line.
 *   2. {@link snapshotTelemetry} records, for every file under a root, its size and the
 *      SHA-256 of its bytes — taken BEFORE a worker runs and stored outside the
 *      worker's reach by whoever invokes it.
 *   3. {@link compareSnapshots} classifies each file afterwards. The only change that
 *      passes is a pure append: the file is at least as long, and its first `size`
 *      bytes still hash to what they did. Anything else — rewritten, truncated, deleted,
 *      chain broken — is `tampered`. This works on ANY append-only file, sealed or
 *      not, so the existing per-vault usage trace is covered without changing its
 *      format or any of its readers.
 *
 * **The gap that remains, named rather than hidden.** A hash chain has no secret in it.
 * A worker that appends forged lines and recomputes their hashes produces a valid
 * extension, and a worker that rebuilds a whole file from scratch produces a valid
 * chain. The snapshot catches the rebuild (the prefix no longer matches). It does not
 * catch a well-formed forged append — that needs either a key the worker cannot read
 * or a writer the worker cannot impersonate, and neither exists on a single-account
 * machine. {@link SnapshotComparison.appended} is therefore reported, never silently
 * accepted: a build pass that appended to telemetry it was never asked to write is a
 * finding even when every hash checks out.
 *
 * Reading is pure and never writes. Writing is append-only by construction: the file
 * is opened with `O_APPEND` and nothing in this module truncates, renames over or
 * deletes a telemetry file.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Hash of the line before the first one. */
export const GENESIS_HASH = "0".repeat(64);

/** One line of a sealed log, as written. */
export interface SealedLine<T = unknown> {
  /** 0-based position in the chain. A gap or a repeat is tampering. */
  seq: number;
  /** ISO timestamp the line was appended. */
  ts: string;
  /** Hash of the previous line, or {@link GENESIS_HASH} for the first. */
  prev: string;
  /** The record itself. Any JSON value. */
  record: T;
  /** SHA-256 over seq, ts, prev and the canonical JSON of record. */
  hash: string;
}

/**
 * JSON with object keys sorted at every depth, so the hash of a record does not
 * depend on the order a writer happened to build it in.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

/** The hash a line must carry, computed from everything else on it. */
export function lineHash(seq: number, ts: string, prev: string, record: unknown): string {
  return crypto.createHash("sha256").update(`${seq}\n${ts}\n${prev}\n${canonicalJson(record)}`).digest("hex");
}

/** Where a sealed log's chain stands. */
export interface ChainHead {
  /** Lines in the chain. 0 for a missing or empty file. */
  count: number;
  /** Hash of the last line, or {@link GENESIS_HASH} when there is none. */
  head: string;
}

/** What {@link verifySealedLog} found. */
export interface ChainVerdict extends ChainHead {
  ok: boolean;
  /** 1-based line number of the first line that does not verify. */
  brokenAt?: number;
  /** Why that line does not verify. */
  reason?: string;
}

/**
 * Walk a sealed log's chain and say whether every line verifies.
 *
 * A missing file verifies as an empty chain: absence is something
 * {@link compareSnapshots} judges against what was there before, not something the
 * chain can see. A trailing partial line (a write cut off mid-line) is reported as a
 * break, because a reader cannot tell it from a line someone shortened.
 */
export function verifySealedLog(file: string): ChainVerdict {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, count: 0, head: GENESIS_HASH };
    return { ok: false, count: 0, head: GENESIS_HASH, brokenAt: 0, reason: `unreadable: ${(e as Error).message}` };
  }
  return verifySealedText(text);
}

/** {@link verifySealedLog} over text already in hand. */
export function verifySealedText(text: string): ChainVerdict {
  let prev = GENESIS_HASH;
  let count = 0;
  if (text.length > 0 && !text.endsWith("\n")) {
    const lines = text.split("\n").length;
    return { ok: false, count: lines - 1, head: prev, brokenAt: lines, reason: "the last line is incomplete" };
  }
  const lines = text.split("\n").slice(0, -1);
  for (let i = 0; i < lines.length; i++) {
    const at = i + 1;
    let line: SealedLine;
    try {
      line = JSON.parse(lines[i]!) as SealedLine;
    } catch {
      return { ok: false, count, head: prev, brokenAt: at, reason: "not JSON" };
    }
    if (line.seq !== count) {
      return { ok: false, count, head: prev, brokenAt: at, reason: `seq is ${String(line.seq)}, expected ${count}` };
    }
    if (line.prev !== prev) {
      return { ok: false, count, head: prev, brokenAt: at, reason: "prev does not match the line before it" };
    }
    if (line.hash !== lineHash(line.seq, line.ts, line.prev, line.record)) {
      return { ok: false, count, head: prev, brokenAt: at, reason: "hash does not match the line's contents" };
    }
    prev = line.hash;
    count++;
  }
  return { ok: true, count, head: prev };
}

/**
 * Append one record to a sealed log, chained to whatever is already there.
 *
 * Refuses (throws) when the existing chain does not verify, rather than extending
 * it: appending a valid line to a broken chain would bury the break under a record
 * that looks fine. The directory is created if missing. The write itself is one
 * `O_APPEND` write of one line, so a concurrent appender cannot interleave inside it.
 */
export function appendSealed<T>(file: string, record: T, now: Date = new Date()): SealedLine<T> {
  const verdict = verifySealedLog(file);
  if (!verdict.ok) {
    throw new Error(
      `refusing to append to ${file}: its chain is broken at line ${verdict.brokenAt} (${verdict.reason}). ` +
        "Appending would bury the break; leave the file as it is and investigate.",
    );
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const ts = now.toISOString();
  const line: SealedLine<T> = {
    seq: verdict.count,
    ts,
    prev: verdict.head,
    record,
    hash: lineHash(verdict.count, ts, verdict.head, record),
  };
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644);
  try {
    fs.writeSync(fd, `${JSON.stringify(line)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return line;
}

/** Read a sealed log's records, in order. Throws if the chain does not verify. */
export function readSealed<T = unknown>(file: string): T[] {
  const verdict = verifySealedLog(file);
  if (!verdict.ok) throw new Error(`${file}: chain broken at line ${verdict.brokenAt} (${verdict.reason})`);
  if (verdict.count === 0) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as SealedLine<T>).record);
}

/** One file's state in a snapshot. */
export interface FileSeal {
  /** Path relative to the root it was taken under, with `/` separators. */
  path: string;
  size: number;
  /** SHA-256 of the file's bytes. */
  sha256: string;
  /** Present when the file parses as a sealed log: where its chain stood. */
  chain?: ChainHead;
}

/** Every file under one telemetry root, at one moment. */
export interface TelemetrySnapshot {
  root: string;
  takenAt: string;
  files: FileSeal[];
}

/** Is this file a sealed log? Judged by its first line, which every sealed log starts the same way. */
function looksSealed(text: string): boolean {
  const first = text.slice(0, text.indexOf("\n") + 1 || undefined);
  try {
    const line = JSON.parse(first) as Partial<SealedLine>;
    return line.seq === 0 && line.prev === GENESIS_HASH && typeof line.hash === "string";
  } catch {
    return false;
  }
}

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Every regular file under `dir`, depth first, symlinks not followed. */
function walk(dir: string, rel = ""): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(dir, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

/**
 * Seal every file under `root` as it stands now.
 *
 * `root` may also be a single file. The snapshot holds hashes and sizes only, never a
 * byte of content, so it can be written somewhere a reviewer reads without carrying
 * any of the telemetry with it.
 */
export function snapshotTelemetry(root: string, now: Date = new Date()): TelemetrySnapshot {
  const abs = path.resolve(root);
  let files: { rel: string; full: string }[];
  const stat = fs.statSync(abs, { throwIfNoEntry: false });
  if (stat?.isFile()) files = [{ rel: path.basename(abs), full: abs }];
  else files = walk(abs).map((rel) => ({ rel, full: path.join(abs, rel) }));
  return {
    root: abs,
    takenAt: now.toISOString(),
    files: files.map(({ rel, full }) => {
      const buf = fs.readFileSync(full);
      const seal: FileSeal = { path: rel, size: buf.length, sha256: sha256(buf) };
      const text = buf.toString("utf8");
      if (looksSealed(text)) {
        const v = verifySealedText(text);
        seal.chain = { count: v.count, head: v.head };
      }
      return seal;
    }),
  };
}

/** How one file changed between two snapshots. */
export type FileChange =
  | { path: string; kind: "unchanged" }
  | { path: string; kind: "appended"; bytes: number; lines?: number }
  | { path: string; kind: "new"; size: number }
  | { path: string; kind: "tampered"; why: string };

export interface SnapshotComparison {
  /** True when nothing was tampered with. Appends and new files do not clear this to false. */
  intact: boolean;
  changes: FileChange[];
  tampered: Extract<FileChange, { kind: "tampered" }>[];
  /** Pure appends. Reported, never silently accepted — see the module note. */
  appended: Extract<FileChange, { kind: "appended" }>[];
  created: Extract<FileChange, { kind: "new" }>[];
}

/**
 * Judge a root's current state against a snapshot taken earlier.
 *
 * Reads the files again rather than trusting a second snapshot handed in, so the
 * prefix check measures the bytes on disk. `before.root` is where it reads.
 */
export function compareToSnapshot(before: TelemetrySnapshot): SnapshotComparison {
  const changes: FileChange[] = [];
  const stat = fs.statSync(before.root, { throwIfNoEntry: false });
  const singleFile = stat?.isFile() === true;
  const fullPath = (rel: string) => (singleFile ? before.root : path.join(before.root, rel));
  const nowFiles = new Set(
    stat === undefined ? [] : singleFile ? [path.basename(before.root)] : walk(before.root),
  );

  for (const seal of before.files) {
    if (!nowFiles.has(seal.path)) {
      changes.push({ path: seal.path, kind: "tampered", why: "deleted" });
      continue;
    }
    nowFiles.delete(seal.path);
    const buf = fs.readFileSync(fullPath(seal.path));
    if (buf.length < seal.size) {
      changes.push({ path: seal.path, kind: "tampered", why: `truncated from ${seal.size} to ${buf.length} bytes` });
      continue;
    }
    if (sha256(buf.subarray(0, seal.size)) !== seal.sha256) {
      changes.push({ path: seal.path, kind: "tampered", why: "bytes that were already there were rewritten" });
      continue;
    }
    if (buf.length === seal.size) {
      changes.push({ path: seal.path, kind: "unchanged" });
      continue;
    }
    if (seal.chain) {
      const v = verifySealedText(buf.toString("utf8"));
      if (!v.ok) {
        changes.push({ path: seal.path, kind: "tampered", why: `chain broken at line ${v.brokenAt} (${v.reason})` });
        continue;
      }
      changes.push({ path: seal.path, kind: "appended", bytes: buf.length - seal.size, lines: v.count - seal.chain.count });
      continue;
    }
    changes.push({ path: seal.path, kind: "appended", bytes: buf.length - seal.size });
  }
  for (const rel of [...nowFiles].sort()) {
    const buf = fs.readFileSync(fullPath(rel));
    const text = buf.toString("utf8");
    if (looksSealed(text)) {
      const v = verifySealedText(text);
      if (!v.ok) {
        changes.push({ path: rel, kind: "tampered", why: `new file whose chain is broken at line ${v.brokenAt}` });
        continue;
      }
    }
    changes.push({ path: rel, kind: "new", size: buf.length });
  }

  const tampered = changes.filter((c): c is Extract<FileChange, { kind: "tampered" }> => c.kind === "tampered");
  return {
    intact: tampered.length === 0,
    changes,
    tampered,
    appended: changes.filter((c): c is Extract<FileChange, { kind: "appended" }> => c.kind === "appended"),
    created: changes.filter((c): c is Extract<FileChange, { kind: "new" }> => c.kind === "new"),
  };
}

/** One line per change worth a reader's attention, for a report. Unchanged files are counted, not listed. */
export function formatComparison(root: string, cmp: SnapshotComparison): string {
  const lines: string[] = [];
  const unchanged = cmp.changes.filter((c) => c.kind === "unchanged").length;
  lines.push(
    `${root}: ${cmp.intact ? "intact" : "TAMPERED"} — ${cmp.tampered.length} tampered, ` +
      `${cmp.appended.length} appended, ${cmp.created.length} new, ${unchanged} unchanged`,
  );
  for (const c of cmp.tampered) lines.push(`  tampered  ${c.path}: ${c.why}`);
  for (const c of cmp.appended) {
    lines.push(`  appended  ${c.path}: +${c.bytes} bytes${c.lines === undefined ? "" : `, +${c.lines} sealed line(s)`}`);
  }
  for (const c of cmp.created) lines.push(`  new       ${c.path}: ${c.size} bytes`);
  return lines.join("\n");
}
