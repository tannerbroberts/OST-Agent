/**
 * The held-out runner freezes real starting states, plays each with a harness,
 * and puts exactly the configured number of scored runs into the ledger.
 *
 * Played with a stub pass: the production pass needs a signed-in Claude Code
 * CLI and spends real usage, which a test must not. The stub stands where
 * `autonomous-pass.sh` stands, so everything around it — snapshot, scratch
 * copy, spend ceiling, scoring with the gate's own metric, ledger record — is
 * the code a real run goes through.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { listTasks, runHeldOutTasks, snapshotTasks, type PassCommand } from "../../scripts/held-out-runner.js";
import { loadHarnessGateConfig } from "../../src/eval/harness-gate/config.js";
import { opaqueId, readLedger } from "../../src/eval/harness-gate/ledger.js";
import { initVault } from "../../src/runner/init.js";

const REPO = path.resolve(__dirname, "../..");
const config = loadHarnessGateConfig(REPO);
// Which side of the split a name falls on is fixed by the salted hash; these two
// were checked with `npm run harness-gate -- split` on 2026-12-30.
const HELD_OUT = "dome-bricks";
const DEV = "about-time";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const commitAll = (cwd: string, msg: string) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg);
};

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "heldout-test-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A project vault with three commits: init, then two more notes. */
async function project(name: string): Promise<string> {
  const vault = path.join(root, "instances", name);
  await initVault(vault, "Test mandate", "Test outcome");
  if (!fs.existsSync(path.join(vault, ".git", "HEAD")) || !git(vault, "log", "--oneline")) commitAll(vault, "init");
  fs.writeFileSync(path.join(root, "instances", `${name}.inbox`, "note.md"), "a customer note\n");
  fs.writeFileSync(path.join(vault, "Later note one.md"), "---\nlayer: Opportunity\n---\nlater\n");
  commitAll(vault, "one");
  fs.writeFileSync(path.join(vault, "Later note two.md"), "---\nlayer: Opportunity\n---\nlater\n");
  commitAll(vault, "two");
  return vault;
}

/** A scoring repo (gate config + empty ledger) and a harness checkout to version. */
function scoringRepo(): { repo: string; harness: string } {
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "eval"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "eval", "harness-gate.json"), path.join(repo, "eval", "harness-gate.json"));
  fs.writeFileSync(path.join(repo, config.ledger), "");
  const harness = path.join(root, "harness");
  fs.mkdirSync(path.join(harness, ".claude", "skills", "x"), { recursive: true });
  fs.writeFileSync(path.join(harness, ".claude", "skills", "x", "SKILL.md"), "a skill\n");
  git(harness, "init", "-q");
  commitAll(harness, "harness");
  return { repo, harness };
}

describe("snapshot", () => {
  test("freezes the start and the middle of a held-out project's history, each with its inbox and a loop block", async () => {
    const vault = await project(HELD_OUT);
    const tasks = snapshotTasks({ instanceVault: vault, group: HELD_OUT, tasksDir: path.join(root, "tasks"), config });
    expect(tasks.map((t) => t.task)).toEqual(["start", "mid"]);
    const start = path.join(root, "tasks", HELD_OUT, "start");
    // The start is the vault as init left it: the later notes are not there yet.
    expect(fs.existsSync(path.join(start, "vault", "Later note one.md"))).toBe(false);
    expect(fs.existsSync(path.join(start, "vault", "Later note two.md"))).toBe(false);
    expect(fs.readFileSync(path.join(start, `${HELD_OUT}.inbox`, "note.md"), "utf8")).toContain("customer note");
    const cfg = YAML.parse(fs.readFileSync(path.join(start, "vault", "ost.config.yaml"), "utf8")) as { loop?: { cadence?: string; spend?: unknown } };
    expect(cfg.loop?.cadence).toBe("30m");
    // No spend ceiling is frozen into a task: that is the operator's number, per run.
    expect(cfg.loop?.spend).toBeUndefined();
    expect(git(path.join(start, "vault"), "status", "--porcelain")).toBe("");
    // The source project is untouched.
    expect(git(vault, "log", "--oneline").split("\n")).toHaveLength(3);
  });

  test("refuses a dev-split project — its runs would never count", async () => {
    const vault = await project(DEV);
    expect(() => snapshotTasks({ instanceVault: vault, group: DEV, tasksDir: path.join(root, "tasks"), config })).toThrow(/dev split/);
    expect(fs.existsSync(path.join(root, "tasks", DEV))).toBe(false);
  });

  test("a frozen task is never overwritten", async () => {
    const vault = await project(HELD_OUT);
    const opts = { instanceVault: vault, group: HELD_OUT, tasksDir: path.join(root, "tasks"), config };
    snapshotTasks(opts);
    expect(() => snapshotTasks(opts)).toThrow(/frozen once/);
  });
});

describe("run", () => {
  test("records the configured repeats per task under the harness's version, and reuses them on the next call", async () => {
    const vault = await project(HELD_OUT);
    const tasksDir = path.join(root, "tasks");
    snapshotTasks({ instanceVault: vault, group: HELD_OUT, tasksDir, config });
    const { repo, harness } = scoringRepo();
    const seen: string[] = [];
    const pass: PassCommand = (h, v) => {
      seen.push(h);
      // The pass plays a scratch copy with the operator's ceiling declared, never the frozen task.
      const cfg = YAML.parse(fs.readFileSync(path.join(v, "ost.config.yaml"), "utf8")) as { loop: { spend: { ceilingWeightedTokens: number } } };
      expect(cfg.loop.spend.ceilingWeightedTokens).toBe(123_456);
      expect(v.startsWith(tasksDir)).toBe(false);
      return { ok: true, detail: "exit 0" };
    };
    const first = runHeldOutTasks({ harnessDir: harness, tasksDir, repo, pass, passCeilingWeightedTokens: 123_456, log: () => {} });
    const want = Math.max(config.repeats.baselinePerTask, config.repeats.candidatePerTask);
    expect(first).toEqual({ recorded: 2 * want, failed: [], tasks: 2 });
    expect(seen.every((h) => h === harness)).toBe(true);

    const { records } = readLedger(path.join(repo, config.ledger));
    expect(records).toHaveLength(2 * want);
    expect(new Set(records.map((r) => r.group))).toEqual(new Set([opaqueId("group", HELD_OUT)]));
    // Opaque ids only: the project's name never reaches the ledger.
    expect(fs.readFileSync(path.join(repo, config.ledger), "utf8")).not.toContain(HELD_OUT);
    for (const r of records) expect(r.score).toBeGreaterThanOrEqual(0);

    const again = runHeldOutTasks({ harnessDir: harness, tasksDir, repo, pass, passCeilingWeightedTokens: 123_456, log: () => {} });
    expect(again.recorded).toBe(0);
  });

  test("a pass that fails is reported and never scored", async () => {
    const vault = await project(HELD_OUT);
    const tasksDir = path.join(root, "tasks");
    snapshotTasks({ instanceVault: vault, group: HELD_OUT, tasksDir, config });
    const { repo, harness } = scoringRepo();
    const res = runHeldOutTasks({ harnessDir: harness, tasksDir, repo, pass: () => ({ ok: false, detail: "exit 13" }), passCeilingWeightedTokens: 1, log: () => {} });
    expect(res.recorded).toBe(0);
    expect(res.failed[0]).toMatch(/exit 13/);
    expect(readLedger(path.join(repo, config.ledger)).records).toEqual([]);
  });

  test("dev-split groups under the tasks directory are never played", async () => {
    fs.mkdirSync(path.join(root, "tasks", DEV, "start", "vault"), { recursive: true });
    fs.writeFileSync(path.join(root, "tasks", DEV, "start", "vault", "ost.config.yaml"), "outcome: x\n");
    expect(listTasks(path.join(root, "tasks"), config)).toEqual([]);
  });
});
