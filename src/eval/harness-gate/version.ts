/**
 * The harness version — a content hash of every harness file, so each score is
 * tied to exactly the prompts, skills, rules and loop code that produced it.
 *
 * A hand-maintained version string can be forgotten, bumped without a change, or
 * left alone across one. A content hash cannot: two checkouts with the same
 * harness files have the same version whatever their commit, and any edit to a
 * harness file gives a new one. That is what lets the gate say "these runs were
 * of the baseline, these of the candidate" without trusting anyone's label.
 *
 * Each file contributes its git blob id (`sha1("blob <len>\0" + bytes)`), which is
 * computed here from bytes for a working tree and read from `git ls-tree` for a
 * commit, so the two agree: a version computed before committing is the version
 * CI computes after.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isHarnessPath, type HarnessGateConfig } from "./config.js";

export interface HarnessManifest {
  /** `h-` and twelve hex digits. */
  readonly version: string;
  /** Every hashed file with its blob id, sorted by path. */
  readonly files: readonly { readonly path: string; readonly blob: string }[];
}

export function gitBlobId(bytes: Buffer): string {
  return crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function versionOf(files: { path: string; blob: string }[]): HarnessManifest {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = crypto.createHash("sha256");
  for (const f of sorted) h.update(`${f.path}\0${f.blob}\n`);
  return { version: `h-${h.digest("hex").slice(0, 12)}`, files: sorted };
}

/** The harness version at a commit (any ref git accepts). */
export function harnessVersionAtRef(repoRoot: string, ref: string, config: HarnessGateConfig): HarnessManifest {
  const out = execFileSync("git", ["ls-tree", "-r", "-z", ref], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
  const files: { path: string; blob: string }[] = [];
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    // "<mode> <type> <object>\t<path>"
    const tab = entry.indexOf("\t");
    const [, type, object] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    if (type === "blob" && isHarnessPath(file, config)) files.push({ path: file, blob: object! });
  }
  return versionOf(files);
}

/** The harness version of the files as they are on disk now, tracked or not. */
export function harnessVersionOfWorktree(repoRoot: string, config: HarnessGateConfig): HarnessManifest {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  }).toString("utf8");
  const files: { path: string; blob: string }[] = [];
  for (const file of new Set(listed.split("\0").filter(Boolean))) {
    if (!isHarnessPath(file, config)) continue;
    const abs = path.join(repoRoot, file);
    if (!fs.existsSync(abs)) continue; // deleted but not yet staged
    files.push({ path: file, blob: gitBlobId(fs.readFileSync(abs)) });
  }
  return versionOf(files);
}
