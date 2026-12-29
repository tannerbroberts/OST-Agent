/**
 * `npm run harness-gate -- <command>` — the harness gate's command line.
 *
 *   version  [--ref <ref>]                  the harness version of the working tree, or of a commit
 *   split    <group...>                     which side of the held-out split each group is on (by its recorded id)
 *   status                                  what the ledger holds, per group and per harness version
 *   record   --group G --task T (--score S | --vault DIR) [--by WHO]
 *                                           append one scored run of the working tree's harness
 *   check    --base <ref> [--head <ref>] [--branch B] [--labels a,b] [--summary FILE]
 *                                           the gate: exit 1 when a change must not merge
 *
 * See docs/reference/harness-gate.md for what each number means and why the
 * defaults in eval/harness-gate.json are what they are.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { HARNESS_GATE_CONFIG_PATH, loadHarnessGateConfig, parseHarnessGateConfig, type HarnessGateConfig } from "../src/eval/harness-gate/config.js";
import { harnessVersionAtRef, harnessVersionOfWorktree } from "../src/eval/harness-gate/version.js";
import { splitOf, splitPosition } from "../src/eval/harness-gate/split.js";
import { appendOnlyViolations, appendRecord, opaqueId, parseLedger, readLedger } from "../src/eval/harness-gate/ledger.js";
import { evaluateHarnessChange, inventory, renderVerdict } from "../src/eval/harness-gate/gate.js";
import { changeScope, enforcementFor, policyViolations } from "../src/eval/harness-gate/policy.js";
import { scoreTree } from "../src/eval/golden-set.js";
import { Vault } from "../src/ost/vault.js";

const git = (root: string, args: string[]) =>
  execFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");

function repoRoot(): string {
  return git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
}

function currentBranch(root: string): string | undefined {
  try {
    const b = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    return b === "HEAD" ? undefined : b;
  } catch {
    return undefined;
  }
}

function showAt(root: string, ref: string, file: string): string {
  try {
    return git(root, ["show", `${ref}:${file}`]);
  } catch {
    return "";
  }
}

const program = new Command().name("harness-gate");

program
  .command("version")
  .option("--ref <ref>", "a commit; default is the working tree")
  .option("--files", "list the hashed files too")
  .action((opts: { ref?: string; files?: boolean }) => {
    const root = repoRoot();
    const config = loadHarnessGateConfig(root);
    const m = opts.ref ? harnessVersionAtRef(root, opts.ref, config) : harnessVersionOfWorktree(root, config);
    console.log(m.version);
    if (opts.files) for (const f of m.files) console.log(`  ${f.blob}  ${f.path}`);
  });

program
  .command("split")
  .argument("<groups...>")
  .action((groups: string[]) => {
    const config = loadHarnessGateConfig(repoRoot());
    for (const name of groups) {
      const g = opaqueId("group", name);
      console.log(`${splitOf(g, config)}\t${splitPosition(g, config.split.salt).toFixed(4)}\t${g}\t${name}`);
    }
  });

program.command("status").action(() => {
  const root = repoRoot();
  const config = loadHarnessGateConfig(root);
  const { records, bad } = readLedger(path.join(root, config.ledger));
  const inv = inventory(records, config);
  console.log(`ledger: ${config.ledger} — ${records.length} record(s) on any metric, ${bad.length} unreadable line(s)`);
  console.log(`metric: ${config.metric.name}; held out: ${config.split.heldOutPercent}% of groups`);
  console.log(`current harness (working tree): ${harnessVersionOfWorktree(root, config).version}`);
  console.log("groups:");
  if (inv.groups.length === 0) console.log("  (none scored yet)");
  for (const g of inv.groups) console.log(`  ${g.split.padEnd(7)} ${g.group}: ${g.tasks} task(s), ${g.runs} run(s)`);
  console.log("harness versions:");
  if (inv.byHarness.length === 0) console.log("  (none scored yet)");
  for (const h of inv.byHarness) console.log(`  ${h.harness}: ${h.heldOutRuns} held-out run(s), ${h.devRuns} dev run(s)`);
  const heldOutTasks = inv.groups.filter((g) => g.split === "heldout").reduce((s, g) => s + g.tasks, 0);
  const heldOutGroups = inv.groups.filter((g) => g.split === "heldout").length;
  console.log(
    `held-out: ${heldOutTasks} task(s) in ${heldOutGroups} group(s); a verdict needs ${config.minimums.heldOutTasks} task(s) in ${config.minimums.heldOutGroups} group(s), each run ${config.repeats.baselinePerTask}× on the baseline and ${config.repeats.candidatePerTask}× on the candidate`,
  );
  if (bad.length > 0) process.exitCode = 1;
});

program
  .command("record")
  .requiredOption("--group <group>", "the project or instance the task came from")
  .requiredOption("--task <task>", "the task id within the group")
  .option("--score <n>", "the score this run earned")
  .option("--vault <dir>", "score the vault after the run with the golden-set scorer (metric tree-score)")
  .option("--by <who>", "who or what ran the evaluation")
  .action((opts: { group: string; task: string; score?: string; vault?: string; by?: string }) => {
    const root = repoRoot();
    const config = loadHarnessGateConfig(root);
    let score: number;
    if (opts.vault) {
      if (config.metric.name !== "tree-score") throw new Error(`--vault scores tree-score, but the configured metric is ${config.metric.name}`);
      score = scoreTree(new Vault(opts.vault, { create: false }).readTree()).score;
    } else if (opts.score !== undefined) {
      score = Number(opts.score);
      if (!Number.isFinite(score)) throw new Error(`--score must be a number, got ${opts.score}`);
    } else {
      throw new Error("give --score or --vault");
    }
    const harness = harnessVersionOfWorktree(root, config).version;
    let commit: string | undefined;
    try {
      commit = git(root, ["rev-parse", "HEAD"]).trim();
    } catch {
      commit = undefined;
    }
    const group = opaqueId("group", opts.group);
    const task = opaqueId("task", `${opts.group}/${opts.task}`);
    const rec = { ts: new Date().toISOString(), harness, metric: config.metric.name, group, task, score, ...(opts.by ? { by: opts.by } : {}), ...(commit ? { commit } : {}) };
    appendRecord(path.join(root, config.ledger), rec);
    console.log(`recorded ${score} for ${opts.group}/${opts.task} as ${group}/${task} under ${harness} (${splitOf(group, config)} split)`);
  });

program
  .command("check")
  .requiredOption("--base <ref>", "the commit the change is judged against")
  .option("--head <ref>", "the changed commit", "HEAD")
  .option("--branch <name>", "the change's branch (default: $GITHUB_HEAD_REF, else the checked-out branch)")
  .option("--labels <list>", "comma-separated pull request labels")
  .option("--summary <file>", "also append the markdown report here (e.g. $GITHUB_STEP_SUMMARY)")
  .action((opts: { base: string; head: string; branch?: string; labels?: string; summary?: string }) => {
    const root = repoRoot();
    // The gate's own definition is read from the BASE commit: a change cannot
    // loosen the rules it is about to be judged by.
    const baseConfigText = showAt(root, opts.base, HARNESS_GATE_CONFIG_PATH);
    const config: HarnessGateConfig = baseConfigText ? parseHarnessGateConfig(baseConfigText) : loadHarnessGateConfig(root);
    const mergeBase = git(root, ["merge-base", opts.base, opts.head]).trim();
    const changed = git(root, ["diff", "--name-only", `${mergeBase}`, opts.head]).split("\n").filter(Boolean);
    const scope = changeScope(changed, config);
    const ledgerProblems = scope.ledgerChanged ? appendOnlyViolations(showAt(root, mergeBase, config.ledger), showAt(root, opts.head, config.ledger)) : [];
    const head = parseLedger(showAt(root, opts.head, config.ledger));
    if (head.bad.length > 0) ledgerProblems.push(...head.bad.map((b) => `ledger line ${b.line} is unreadable: ${b.reason}`));
    const violations = policyViolations(scope, ledgerProblems);

    const commitMessages = git(root, ["log", "--format=%B%x00", `${mergeBase}..${opts.head}`]).split("\0");
    const enforcement = enforcementFor(
      { branch: opts.branch || process.env.GITHUB_HEAD_REF || currentBranch(root), labels: opts.labels?.split(",").map((s) => s.trim()).filter(Boolean), commitMessages },
      config,
    );

    const baseline = harnessVersionAtRef(root, mergeBase, config).version;
    const candidate = harnessVersionAtRef(root, opts.head, config).version;
    const verdict = evaluateHarnessChange({ config, records: head.records, baseline, candidate });
    let report = renderVerdict(verdict, enforcement);
    if (violations.length > 0) report += `\n\n### Rule violations (these block whatever the scores say)\n\n${violations.map((v) => `- ${v}`).join("\n")}`;
    if (!verdict.passed && verdict.status !== "no-harness-change") {
      report += `\n\nTo score a harness: check it out, run it on each held-out task the configured number of times, and append each result with \`npm run harness-gate -- record\`. See docs/reference/harness-gate.md.`;
    }
    console.log(report);
    if (opts.summary) fs.appendFileSync(opts.summary, `${report}\n`);
    const blocked = violations.length > 0 || (!verdict.passed && enforcement.enforced);
    process.exitCode = blocked ? 1 : 0;
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
});
