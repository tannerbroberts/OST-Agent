# Prompt pruning — taking out what does no measurable work

OST-Agent's instructions are a short core skill plus rules modules that `ost_next_work`
hands over when their work comes up (`src/knowledge/skill-modules.ts`). The pruner tries
taking each module, section or rule out — or replacing it with a shorter version — and
keeps the change only when the held-out gate ([harness-gate.md](harness-gate.md)) shows
results did not drop beyond its noise floor. A kept change is one line in
`src/knowledge/retired-units.json`, with the scores that justified it. The MUST NOTs are
never offered: a work score is no evidence that a safety rule is unneeded.

## What it costs

A score needs real passes. For each harness version compared, every held-out task is
played `repeats` times (3 by default, `eval/harness-gate.json`), and the gate needs at
least 8 tasks. With two tasks per project — its start and the middle of its history —
that is 24 full unattended passes for the baseline, once, and 24 more per candidate. One
pass that builds a project's tree from its start used about 220,000 tokens and 6 minutes
on 2026-12-29. Keep `--max` small.

## Doing it by hand

On a machine with the Claude Code CLI signed in (`claude setup-token` for an unattended
one) and the project vaults to hand:

1. **Freeze the held-out tasks, once.** Only held-out projects are accepted; the split is
   a fixed hash, so `npm run harness-gate -- split <project>` tells you which they are.
   Keep the folder outside this repository — it is someone's project, and the repository
   is public — and away from anything that proposes harness changes.

   ```bash
   export OST_HELDOUT_TASKS=~/ost-heldout-tasks
   npm run held-out -- snapshot /path/to/project-vault --group project-name
   npm run held-out -- list
   ```

2. **Prune.** `OST_HELDOUT_PASS_CEILING` is the most one pass may spend, in weighted
   tokens; the runner refuses to pick it for you, for the same reason the unattended loop
   does. `--apply` writes the kept changes into `retired-units.json` and regenerates the
   skill.

   ```bash
   export OST_HELDOUT_PASS_CEILING=3000000
   npm run prune:prompts -- --runner scripts/held-out-runner.ts --max 2 --apply
   ```

3. **Ship it** like any other change: the scores the runner appended to
   `eval/harness-scores.jsonl` and the edit to `retired-units.json` go up together, so
   the gate on the pull request reads the same runs the pruner did.

`npm run held-out -- run [--harness <dir>]` plays the tasks for one harness without
pruning — the way to score the current skill on its own.

## On a schedule

`.github/workflows/prune-prompts.yml` runs the same thing on Mondays. On GitHub it can only
score runs already in the ledger, unless the repository variables `OST_HELDOUT_TASKS` and
`OST_HELDOUT_PASS_CEILING` and the secret `CLAUDE_CODE_OAUTH_TOKEN` are set and the
snapshots are present on the runner — each of which is the operator's decision.
