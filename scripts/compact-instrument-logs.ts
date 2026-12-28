/**
 * One-time cleanup: collapse repeated observations in every node's
 * `## Instrument Log`. Run by the operator, never by a loop or an agent.
 *
 *   npx tsx scripts/compact-instrument-logs.ts <vault>           # report only
 *   npx tsx scripts/compact-instrument-logs.ts <vault> --write   # rewrite files
 *
 * The rule and what it preserves are in `src/ost/compact-log.ts`. Only the
 * vault's top-level `.md` files are node files, so only those are read. Commit
 * the result under a `chore(instruments):` subject, which is the build loop's
 * own form, so the hand-edit detector reads it as instrument bookkeeping.
 */
import fs from "node:fs";
import path from "node:path";
import { compactInstrumentLog } from "../src/ost/compact-log.js";

const dir = process.argv[2];
const write = process.argv.includes("--write");
if (!dir || dir.startsWith("--")) throw new Error("usage: compact-instrument-logs.ts <vault> [--write]");

let nodes = 0;
let lines = 0;
let before = 0;
let after = 0;
for (const name of fs.readdirSync(dir).sort()) {
  if (!name.endsWith(".md")) continue;
  const file = path.join(dir, name);
  if (!fs.statSync(file).isFile()) continue;
  const text = fs.readFileSync(file, "utf8");
  const result = compactInstrumentLog(text);
  if (result.skipped) {
    console.log(`skipped  ${name}: ${result.skipped}`);
    continue;
  }
  if (result.removed === 0) continue;
  const was = Buffer.byteLength(text);
  const now = Buffer.byteLength(result.text);
  nodes++;
  lines += result.removed;
  before += was;
  after += now;
  console.log(`${String(result.removed).padStart(5)} lines  ${kb(was)} → ${kb(now)}  ${name}`);
  if (write) fs.writeFileSync(file, result.text, "utf8");
}
console.log(
  `\n${nodes} node(s), ${lines} repeated line(s) ${write ? "removed" : "removable"}, ${kb(before)} → ${kb(after)}` +
    (write ? "" : "  (dry run; pass --write to rewrite)"),
);

function kb(n: number): string {
  return `${(n / 1024).toFixed(0)} KB`;
}
