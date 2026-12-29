/**
 * Sealed telemetry: every way an improvement pass could rewrite a record is
 * caught, and the one way it cannot be (a well-formed forged append) is reported
 * rather than passed silently.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  appendSealed,
  compareToSnapshot,
  formatComparison,
  GENESIS_HASH,
  lineHash,
  readSealed,
  snapshotTelemetry,
  verifySealedLog,
  type SealedLine,
} from "../../src/telemetry/sealed-log.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sealed-log-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const at = (n: number) => new Date(Date.UTC(2026, 11, 29, 12, 0, n));

function seeded(file = path.join(dir, "runs.jsonl"), n = 3): string {
  for (let i = 0; i < n; i++) appendSealed(file, { run: i, score: i * 10 }, at(i));
  return file;
}

function lines(file: string): SealedLine[] {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SealedLine);
}

describe("the chain", () => {
  test("appended records read back in order and the chain verifies", () => {
    const file = seeded();
    expect(readSealed(file)).toEqual([
      { run: 0, score: 0 },
      { run: 1, score: 10 },
      { run: 2, score: 20 },
    ]);
    const v = verifySealedLog(file);
    expect(v).toMatchObject({ ok: true, count: 3 });
    expect(lines(file)[0]!.prev).toBe(GENESIS_HASH);
    expect(lines(file)[1]!.prev).toBe(lines(file)[0]!.hash);
  });

  test("a missing file is an empty chain, not an error", () => {
    expect(verifySealedLog(path.join(dir, "absent.jsonl"))).toEqual({ ok: true, count: 0, head: GENESIS_HASH });
  });

  test("editing a score in place breaks the chain at that line", () => {
    const file = seeded();
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"score":10', '"score":99'));
    expect(verifySealedLog(file)).toMatchObject({ ok: false, brokenAt: 2, reason: expect.stringContaining("hash") });
  });

  test("deleting a middle line breaks the chain", () => {
    const file = seeded();
    const kept = fs.readFileSync(file, "utf8").split("\n").filter((_, i) => i !== 1).join("\n");
    fs.writeFileSync(file, kept);
    expect(verifySealedLog(file)).toMatchObject({ ok: false, brokenAt: 2 });
  });

  test("a line re-hashed after editing still breaks the line after it", () => {
    const file = seeded();
    const ls = lines(file);
    const forged = { ...ls[1]!, record: { run: 1, score: 99 } };
    forged.hash = lineHash(forged.seq, forged.ts, forged.prev, forged.record);
    fs.writeFileSync(file, [ls[0], forged, ls[2]].map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect(verifySealedLog(file)).toMatchObject({ ok: false, brokenAt: 3, reason: expect.stringContaining("prev") });
  });

  test("appending refuses to extend a broken chain", () => {
    const file = seeded();
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"score":10', '"score":99'));
    expect(() => appendSealed(file, { run: 3 })).toThrow(/broken at line 2/);
  });

  test("the hash does not depend on key order", () => {
    expect(lineHash(0, "t", GENESIS_HASH, { a: 1, b: 2 })).toBe(lineHash(0, "t", GENESIS_HASH, { b: 2, a: 1 }));
  });
});

describe("snapshot and compare: what an improvement pass did to a telemetry root", () => {
  test("an untouched root is intact and unchanged", () => {
    seeded();
    const snap = snapshotTelemetry(dir);
    expect(compareToSnapshot(snap)).toMatchObject({ intact: true, tampered: [], appended: [], created: [] });
  });

  test("the snapshot holds hashes and sizes, never content", () => {
    seeded();
    const text = JSON.stringify(snapshotTelemetry(dir));
    expect(text).not.toContain("score");
  });

  test("a valid append by the instance runner is reported as an append, not tampering", () => {
    const file = seeded();
    const snap = snapshotTelemetry(dir);
    appendSealed(file, { run: 3, score: 30 }, at(3));
    const cmp = compareToSnapshot(snap);
    expect(cmp.intact).toBe(true);
    expect(cmp.appended).toEqual([expect.objectContaining({ path: "runs.jsonl", lines: 1 })]);
  });

  test("rewriting the whole file into a fresh, valid chain is still caught", () => {
    // The attack a bare hash chain cannot see: rebuild every line with new values.
    const file = seeded();
    const snap = snapshotTelemetry(dir);
    fs.rmSync(file);
    for (let i = 0; i < 3; i++) appendSealed(file, { run: i, score: 100 }, at(i));
    expect(verifySealedLog(file).ok).toBe(true);
    const cmp = compareToSnapshot(snap);
    expect(cmp.intact).toBe(false);
    expect(cmp.tampered[0]).toMatchObject({ path: "runs.jsonl", why: expect.stringContaining("rewritten") });
  });

  test("truncation and deletion are tampering", () => {
    const a = seeded(path.join(dir, "a.jsonl"));
    const b = seeded(path.join(dir, "sub", "b.jsonl"));
    const snap = snapshotTelemetry(dir);
    fs.truncateSync(a, 10);
    fs.rmSync(b);
    const cmp = compareToSnapshot(snap);
    expect(cmp.tampered.map((t) => [t.path, t.why.split(" ")[0]])).toEqual([
      ["a.jsonl", "truncated"],
      ["sub/b.jsonl", "deleted"],
    ]);
  });

  test("plain append-only JSONL is covered by its prefix, with no format change", () => {
    // The per-vault usage trace is not sealed. It is still append-only, and a
    // rewrite of any byte already in it is caught.
    const usage = path.join(dir, ".ost-agent", "usage", "events.jsonl");
    fs.mkdirSync(path.dirname(usage), { recursive: true });
    fs.writeFileSync(usage, '{"tool":"ost_read_tree","ok":true}\n');
    const snap = snapshotTelemetry(dir);
    fs.appendFileSync(usage, '{"tool":"ost_next_work","ok":true}\n');
    expect(compareToSnapshot(snap)).toMatchObject({ intact: true, appended: [expect.objectContaining({ bytes: 35 })] });
    fs.writeFileSync(usage, fs.readFileSync(usage, "utf8").replace('"ok":true', '"ok":false'));
    expect(compareToSnapshot(snap).intact).toBe(false);
  });

  test("a sealed append whose new lines do not chain is tampering, even with the prefix intact", () => {
    const file = seeded();
    const snap = snapshotTelemetry(dir);
    fs.appendFileSync(file, `${JSON.stringify({ seq: 3, ts: "x", prev: "bad", record: {}, hash: "bad" })}\n`);
    expect(compareToSnapshot(snap).tampered[0]?.why).toContain("chain broken at line 4");
  });

  test("new files are reported, so telemetry a worker wrote where it was never asked is visible", () => {
    seeded();
    const snap = snapshotTelemetry(dir);
    fs.writeFileSync(path.join(dir, "planted.jsonl"), "{}\n");
    const cmp = compareToSnapshot(snap);
    expect(cmp.intact).toBe(true);
    expect(cmp.created).toEqual([{ path: "planted.jsonl", kind: "new", size: 3 }]);
    expect(formatComparison(dir, cmp)).toContain("new       planted.jsonl");
  });

  test("a root that does not exist yet snapshots as empty", () => {
    const snap = snapshotTelemetry(path.join(dir, "not-yet"));
    expect(snap.files).toEqual([]);
    expect(compareToSnapshot(snap).intact).toBe(true);
  });

  test("a single file can be the root", () => {
    const file = seeded();
    const snap = snapshotTelemetry(file);
    expect(snap.files.map((f) => f.path)).toEqual(["runs.jsonl"]);
    fs.writeFileSync(file, "");
    expect(compareToSnapshot(snap).intact).toBe(false);
  });
});
