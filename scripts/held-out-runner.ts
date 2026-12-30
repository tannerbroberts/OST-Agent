/**
 * Play held-out tasks with a given harness and record what each run scored.
 *
 * Why: the held-out gate (`src/eval/harness-gate/`) and the prompt pruner
 * (`scripts/prune-prompts.ts`) both judge a harness by scores in the ledger
 * (`eval/harness-scores.jsonl`), and nothing put scores there. Recording was a
 * hand step. Tanner, 2026-12-30: "Build the runner".
 *
 * Three pieces, each a command of `npm run held-out --`:
 *
 * - `snapshot <instance-vault> --group <name>` freezes tasks from one project's
 *   OST vault: the vault as it was at its first commit (the Outcome only) and at
 *   the middle of its history, each with a copy of its inbox. A task is a
 *   starting state; the same start played by two harnesses is a fair pair.
 *   Only held-out groups are snapshotted — the split (`eval/harness-gate.json`)
 *   decides which, by a fixed hash nobody picks.
 * - `run [--harness <dir>]` plays every held-out task with the harness checked
 *   out at `<dir>` (default: this checkout) until the ledger holds the configured
 *   number of runs of that harness version on it, scores each finished vault with
 *   the gate's own metric (`scoreTree`, tree-score), and appends one record per
 *   run. Runs already in the ledger are reused, so a pruning session pays for the
 *   baseline once.
 * - `list` shows the tasks and how many runs each harness version has.
 *
 * A run is the production unattended pass, not an imitation of it:
 * `examples/automation/autonomous-pass.sh` from the harness being scored, with
 * `OST_AGENT_DIR` pointed at it — so the skill, the commands, the MCP server and
 * the pass script all come from the variant. It needs the Claude Code CLI signed
 * in on the machine (`claude setup-token` for an unattended one) and spends that
 * account's usage: a full comparison is (tasks × repeats) passes per harness.
 *
 * Where the tasks live: `OST_HELDOUT_TASKS`, a directory outside this
 * repository. The repository is public and the snapshots are someone's project;
 * the ledger only ever holds opaque ids (`g-…`, `t-…`). Keep held-out snapshots
 * out of the reach of anything that proposes harness changes — the split is only
 * as good as that.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  loadHarnessGateConfig,
  type HarnessGateConfig,
} from "../src/eval/harness-gate/config.js";
import {
  appendRecord,
  opaqueId,
  readLedger,
  type ScoreRecord,
} from "../src/eval/harness-gate/ledger.js";
import { isHeldOut } from "../src/eval/harness-gate/split.js";
import { harnessVersionOfWorktree } from "../src/eval/harness-gate/version.js";
import { scoreTree } from "../src/eval/golden-set.js";
import { Vault } from "../src/ost/vault.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");

/** The checkpoints taken from each project's history, in order. */
export const CHECKPOINTS = ["start", "mid"] as const;

/** The `loop:` block a snapshot needs so the unattended pass fires once, now. */
const LOOP_BLOCK = {
  cadence: "30m",
  lockTtlMinutes: 120,
  lockWaitMinutes: 0,
  lockHeartbeatMinutes: 4,
};

export interface HeldOutTask {
  /** The project name as given to `snapshot` — never written to the ledger. */
  readonly group: string;
  readonly task: string;
  /** The task's directory: `vault/` plus the inbox where the vault's config points. */
  readonly dir: string;
}

/**
 * git on a task or scratch copy. Snapshots often sit on a mounted or shared
 * folder owned by another user, where git refuses to work in a repository it
 * calls "dubious"; these are copies this runner made, so it trusts them inline.
 */
const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-c", "safe.directory=*", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString("utf8")
    .trim();

/**
 * git, for reading a repository this user may not own — a mounted folder or a
 * shared machine. `safe.directory` is honoured only from the command line or a
 * global config, so reads pass it inline; the snapshot itself is made by
 * copying, never by cloning, because a clone's `upload-pack` does not see it.
 */
const gitRead = (cwd: string, args: string[]) =>
  execFileSync("git", ["-c", "safe.directory=*", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString("utf8")
    .trim();

function copyDir(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
}

/** Where a vault's config says its inbox is, relative to the vault. */
function inboxRelative(vaultDir: string): string | undefined {
  const file = path.join(vaultDir, "ost.config.yaml");
  if (!fs.existsSync(file)) return undefined;
  const cfg = YAML.parse(fs.readFileSync(file, "utf8")) as {
    adapters?: { inbox?: { path?: string } };
  } | null;
  return cfg?.adapters?.inbox?.path;
}

/** Give a snapshot's config a `loop:` block, keeping any it already has. */
function ensureLoopBlock(vaultDir: string): void {
  const file = path.join(vaultDir, "ost.config.yaml");
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  if (doc.has("loop")) return;
  doc.set("loop", LOOP_BLOCK);
  fs.writeFileSync(file, doc.toString());
}

/**
 * The transcripts directory Claude Code writes for a session started in `dir`:
 * its absolute path with every character outside [A-Za-z0-9] turned into `-`,
 * under `~/.claude/projects/`. Declared per run because every run plays in a
 * fresh scratch copy, and the loop's spend check reads it.
 */
export function sessionsDirFor(dir: string): string {
  return path.join(os.homedir(), ".claude", "projects", fs.realpathSync(dir).replace(/[^A-Za-z0-9]/g, "-"));
}

/**
 * Write the spend ceiling into a scratch copy's `loop.spend`. The unattended
 * loop refuses to fire without one, on purpose — "an unattended loop spends
 * real money, and this tool will not pick a ceiling on your behalf" — and
 * neither does this runner: the operator passes it.
 */
function declareSpend(vaultDir: string, ceilingWeightedTokens: number): void {
  const file = path.join(vaultDir, "ost.config.yaml");
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  // A fresh scratch copy has spent nothing yet; the directory has to exist for
  // the loop to read that, and Claude Code writes this run's transcript into it.
  const sessionsDir = sessionsDirFor(vaultDir);
  fs.mkdirSync(sessionsDir, { recursive: true });
  doc.setIn(["loop", "spend"], { ceilingWeightedTokens, windowHours: 24, sessionsDir });
  fs.writeFileSync(file, doc.toString());
  git(vaultDir, ["-c", "user.name=held-out-runner", "-c", "user.email=held-out-runner@localhost", "commit", "-q", "-am", "held-out run: spend ceiling"]);
}

/** The task directory names of one group, in checkpoint order. */
export function snapshotTasks(opts: {
  instanceVault: string;
  group: string;
  tasksDir: string;
  config: HarnessGateConfig;
}): HeldOutTask[] {
  const { instanceVault, group, tasksDir, config } = opts;
  if (!isHeldOut(opaqueId("group", group), config)) {
    throw new Error(
      `${group} is on the dev split, not held out — its runs would never count, and snapshotting it only puts more of the material improvement work learns from next to the held-out tasks. \`npm run harness-gate -- split ${group}\` shows which side it is on.`,
    );
  }
  const commits = gitRead(instanceVault, ["rev-list", "--reverse", "HEAD"])
    .split("\n")
    .filter(Boolean);
  if (commits.length === 0)
    throw new Error(`${instanceVault} has no commits to snapshot`);
  const at: Record<(typeof CHECKPOINTS)[number], string> = {
    start: commits[0]!,
    mid: commits[Math.floor((commits.length - 1) / 2)]!,
  };
  const inbox = inboxRelative(instanceVault);
  const out: HeldOutTask[] = [];
  for (const task of CHECKPOINTS) {
    const dir = path.join(tasksDir, group, task);
    if (fs.existsSync(dir))
      throw new Error(
        `${dir} already exists — a task is frozen once; remove it by hand to re-snapshot`,
      );
    const vault = path.join(dir, "vault");
    fs.mkdirSync(dir, { recursive: true });
    try {
      copyDir(instanceVault, vault);
      git(vault, ["checkout", "-q", "-f", "-B", "held-out", at[task]]);
      git(vault, ["clean", "-q", "-fdx"]);
      if (inbox) {
        const src = path.resolve(instanceVault, inbox);
        const dest = path.resolve(vault, inbox);
        if (!dest.startsWith(dir + path.sep))
          throw new Error(
            `the inbox path ${inbox} leaves the task directory; snapshot it by hand`,
          );
        if (fs.existsSync(src)) copyDir(src, dest);
      }
      ensureLoopBlock(vault);
      // The config edit is part of the frozen start, so it is committed: the pass
      // then starts from a clean tree, the way a scheduled firing does.
      git(vault, [
        "-c",
        "user.name=held-out-runner",
        "-c",
        "user.email=held-out-runner@localhost",
        "commit",
        "-q",
        "-am",
        "held-out snapshot: loop block for an unattended pass",
      ]);
      fs.writeFileSync(
        path.join(dir, "TASK.json"),
        JSON.stringify(
          { group, task, from: at[task], inbox: inbox ?? null },
          null,
          2,
        ) + "\n",
      );
    } catch (e) {
      // A half-written task would be played as if it were frozen; leave nothing.
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    out.push({ group, task, dir });
  }
  return out;
}

/** Every task under `tasksDir`, held-out groups only. */
export function listTasks(
  tasksDir: string,
  config: HarnessGateConfig,
): HeldOutTask[] {
  if (!fs.existsSync(tasksDir)) return [];
  const out: HeldOutTask[] = [];
  for (const group of fs.readdirSync(tasksDir).sort()) {
    if (!isHeldOut(opaqueId("group", group), config)) continue;
    const gdir = path.join(tasksDir, group);
    if (!fs.statSync(gdir).isDirectory()) continue;
    for (const task of fs.readdirSync(gdir).sort()) {
      const dir = path.join(gdir, task);
      if (fs.existsSync(path.join(dir, "vault", "ost.config.yaml")))
        out.push({ group, task, dir });
    }
  }
  return out;
}

/** How a pass is played: given the harness and a scratch copy of the task's vault. */
export type PassCommand = (
  harnessDir: string,
  vaultDir: string,
) => { ok: boolean; detail: string };

/** The production pass: the harness's own `autonomous-pass.sh`, pointed at the harness. */
export const autonomousPass: PassCommand = (harnessDir, vaultDir) => {
  const script = path.join(
    harnessDir,
    "examples",
    "automation",
    "autonomous-pass.sh",
  );
  const r = spawnSync("bash", [script, vaultDir], {
    env: { ...process.env, OST_AGENT_DIR: harnessDir },
    stdio: ["ignore", "inherit", "inherit"],
  });
  return {
    ok: r.status === 0,
    detail: r.error ? r.error.message : `exit ${r.status}`,
  };
};

export interface RunOptions {
  harnessDir: string;
  /** The most one pass may spend, in weighted tokens (eval/attention.ts's ratios). The operator's number, never a default. */
  passCeilingWeightedTokens: number;
  tasksDir: string;
  repo?: string;
  pass?: PassCommand;
  log?: (line: string) => void;
}

/**
 * Bring the ledger up to the configured repeats for this harness on every
 * held-out task. A failed pass is not recorded — a score for a run that did not
 * happen would be a number about nothing — and is reported instead.
 */
export function runHeldOutTasks(opts: RunOptions): {
  recorded: number;
  failed: string[];
  tasks: number;
} {
  const repo = opts.repo ?? REPO;
  const log = opts.log ?? ((l: string) => console.log(l));
  const pass = opts.pass ?? autonomousPass;
  const config = loadHarnessGateConfig(repo);
  const ledger = path.join(repo, config.ledger);
  const harness = harnessVersionOfWorktree(opts.harnessDir, config).version;
  const want = Math.max(
    config.repeats.baselinePerTask,
    config.repeats.candidatePerTask,
  );
  const tasks = listTasks(opts.tasksDir, config);
  let commit: string | undefined;
  try {
    commit = git(opts.harnessDir, ["rev-parse", "HEAD"]);
  } catch {
    commit = undefined;
  }
  let recorded = 0;
  const failed: string[] = [];
  for (const t of tasks) {
    const group = opaqueId("group", t.group);
    const task = opaqueId("task", `${t.group}/${t.task}`);
    const have = readLedger(ledger).records.filter(
      (r) =>
        r.harness === harness &&
        r.task === task &&
        r.metric === config.metric.name,
    ).length;
    for (let i = have; i < want; i++) {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ost-heldout-"));
      try {
        copyDir(t.dir, scratch);
        const vault = path.join(scratch, "vault");
        declareSpend(vault, opts.passCeilingWeightedTokens);
        const r = pass(opts.harnessDir, vault);
        if (!r.ok) {
          failed.push(`${t.group}/${t.task} run ${i + 1}: ${r.detail}`);
          log(
            `failed  ${t.group}/${t.task} run ${i + 1} under ${harness}: ${r.detail}`,
          );
          continue;
        }
        const score = scoreTree(
          new Vault(vault, { create: false }).readTree(),
        ).score;
        const rec: ScoreRecord = {
          ts: new Date().toISOString(),
          harness,
          metric: config.metric.name,
          group,
          task,
          score,
          by: "held-out-runner",
          ...(commit ? { commit } : {}),
        };
        appendRecord(ledger, rec);
        recorded++;
        log(
          `scored  ${t.group}/${t.task} run ${i + 1} under ${harness}: ${score.toFixed(4)}`,
        );
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
  return { recorded, failed, tasks: tasks.length };
}

/** The shape `scripts/prune-prompts.ts --runner` loads. */
export async function runHeldOut(harnessDir: string): Promise<void> {
  const tasksDir = requireTasksDir();
  const { failed, tasks } = runHeldOutTasks({ harnessDir, tasksDir, passCeilingWeightedTokens: requireCeiling() });
  if (tasks === 0)
    throw new Error(
      `no held-out tasks under ${tasksDir} — snapshot some first (npm run held-out -- snapshot)`,
    );
  if (failed.length > 0)
    console.error(
      `${failed.length} held-out pass(es) failed and were not recorded:\n  ${failed.join("\n  ")}`,
    );
}

function requireCeiling(): number {
  const n = Number(process.env.OST_HELDOUT_PASS_CEILING);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(
      "set OST_HELDOUT_PASS_CEILING to the most one held-out pass may spend, in weighted tokens — every pass spends real usage, and this runner will not pick that number for you",
    );
  }
  return n;
}

function requireTasksDir(): string {
  const dir = process.env.OST_HELDOUT_TASKS;
  if (!dir) {
    throw new Error(
      "set OST_HELDOUT_TASKS to the directory holding the held-out task snapshots — outside this repository, which is public, and out of reach of anything that proposes harness changes",
    );
  }
  return path.resolve(dir);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function main(): void {
  const [cmd, target] = process.argv
    .slice(2)
    .filter(
      (a, i, all) =>
        !a.startsWith("--") && !(all[i - 1] ?? "").startsWith("--"),
    );
  const config = loadHarnessGateConfig(REPO);
  if (cmd === "snapshot") {
    const group = arg("--group");
    if (!target || !group)
      throw new Error(
        "usage: npm run held-out -- snapshot <instance-vault> --group <project name>",
      );
    for (const t of snapshotTasks({
      instanceVault: target,
      group,
      tasksDir: requireTasksDir(),
      config,
    }))
      console.log(`froze ${t.group}/${t.task} at ${t.dir}`);
    return;
  }
  if (cmd === "run") {
    const { recorded, failed, tasks } = runHeldOutTasks({
      harnessDir: path.resolve(arg("--harness") ?? REPO),
      tasksDir: requireTasksDir(),
      passCeilingWeightedTokens: requireCeiling(),
    });
    console.log(
      `\n${tasks} held-out task(s); ${recorded} run(s) recorded; ${failed.length} failed.`,
    );
    if (failed.length > 0) process.exitCode = 1;
    return;
  }
  if (cmd === "list") {
    const tasks = listTasks(requireTasksDir(), config);
    const { records } = readLedger(path.join(REPO, config.ledger));
    for (const t of tasks) {
      const id = opaqueId("task", `${t.group}/${t.task}`);
      const byHarness = new Map<string, number>();
      for (const r of records.filter((x) => x.task === id))
        byHarness.set(r.harness, (byHarness.get(r.harness) ?? 0) + 1);
      console.log(
        `${t.group}/${t.task}  ${id}  ${[...byHarness].map(([h, n]) => `${h}×${n}`).join(" ") || "no runs yet"}`,
      );
    }
    return;
  }
  console.error(
    "usage: npm run held-out -- snapshot <instance-vault> --group <name> | run [--harness <dir>] | list",
  );
  process.exitCode = 2;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (e) {
    console.error(`held-out: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
