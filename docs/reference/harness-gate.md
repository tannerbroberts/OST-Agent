# The harness gate — when a telemetry-driven change may merge

OST-Agent learns from telemetry: instances of the agent run on other projects, their runs
are recorded, and improvement work reads those records to propose changes to the
**harness** — the skill, the slash commands, the workflow skeleton, the ruleset, the loop
code, the MCP surface and the automation prompts. Two things make that dangerous:

- **Tuning and judging on the same data.** A change fitted to the runs it was learned from
  will look better on those runs whether or not it is.
- **Run-to-run noise.** The agent is a model; the same harness on the same task scores
  differently on different runs. One run of each side shows noise as often as signal.

The gate refuses both. It is `scripts/harness-gate.ts` (code in `src/eval/harness-gate/`,
settings in `eval/harness-gate.json`). It runs in two places: on every pull request in
`.github/workflows/harness-gate.yml`, and in `ost-agent ship` — the funnel unattended
loops merge through without waiting for GitHub — whenever a branch touches a harness file
or the score ledger (`src/release/gates.declared.ts`).

## What it checks

A pull request that changes a harness file passes only if, on **held-out** tasks scored for
both the baseline harness (the merge base) and the candidate (the pull request's head):

1. **Enough data.** At least `minimums.heldOutTasks` tasks from at least
   `minimums.heldOutGroups` groups, each run `repeats.baselinePerTask` times on the baseline
   and `repeats.candidatePerTask` times on the candidate. Too little data is a **fail**, not
   a pass.
2. **Beyond the noise floor.** The mean per-task improvement must exceed
   `noiseFloor.multiplier × σ × √(1/rb + 1/rc)`, where σ is the pooled run-to-run standard
   deviation of the *baseline's own* repeat runs on the held-out tasks. That product is how
   far apart two averages of the *same* harness typically land on one task; an improvement
   smaller than that is indistinguishable from re-running the old harness.
3. **Significant.** A one-sided paired sign-flip permutation test on the per-task
   differences gives p ≤ `test.alpha`.

Three rules apply whatever the scores say:

- **Same-change goalposts.** A pull request that touches the harness may not also touch a
  `guardedPaths` file — the gate's config, its code, the metric's scorer, or the workflows.
  And the gate reads its settings from the **base** commit, so a pull request is always
  judged by the rules it found.
- **Append-only ledger.** Any edited, removed or reordered line in the score ledger fails.
- **Out of an improvement pass's reach.** The gate's config, code, ledger, metric scorer and
  workflow are on `telemetry-guard.json`, so `ost-agent ship` refuses an unattended branch
  that touches any of them; such a change waits as a pull request for a person.
- **Versions are content hashes.** Every score names the harness version it measured
  (`h-` + 12 hex digits, a hash of every harness file's git blob id). Nobody bumps it by
  hand, so a score cannot be credited to a harness it did not run.

## What it enforces

`enforce.mode` is `telemetry-driven` by default: the gate **blocks** a pull request marked
as telemetry-driven — a branch starting with `improve/`, the `telemetry-driven` label, or a
commit trailer `Telemetry-Driven: yes` — and **reports without blocking** on any other
harness change. Hand-made fixes to the loop are not what the held-out split protects
against, and blocking them on an empty ledger would stop all work. The marker is declared,
not proven: whatever launches improvement workers should give them `improve/` branches
only. `mode: "all"` blocks every harness change; `mode: "report-only"` blocks nothing.

## The defaults, and why

| Setting | Default | Why |
|---|---|---|
| metric | `tree-score` | The golden-set scorer (`src/eval/golden-set.ts`) on the vault after a run, in [0, 1]. It is the one score the repo already holds to a discrimination test, and it needs no model. Its limits are stated in that file. |
| split unit | group (one project) | Tasks from one project share a goal and history; tuning on some of them is tuning on the rest. |
| `split.heldOutPercent` | 30 | Enough held out to test on, most left to learn from. |
| split assignment | `sha256(salt:group)` < 30% | Fixed per group forever: adding projects never moves one across, and nobody picks which are held out. **Never change the salt.** |
| `repeats` | 3 baseline, 3 candidate | Three is the fewest that gives a usable variance per task; the baseline's repeats are what measure the noise floor. |
| `minimums` | 8 tasks, 2 groups | Eight paired tasks let the exact test reach p = 1/256, far under alpha; two groups stop one project from deciding alone. |
| `noiseFloor.multiplier` | 1 | Improvement must exceed one standard deviation of a single task's same-harness difference. |
| test | paired sign-flip, one-sided | No assumption about the score's distribution; pairing by task removes task difficulty. Exact up to 20 tasks, 100,000 seeded draws beyond. |
| `test.alpha` | 0.05 | Conventional, and reachable: the exact test needs at least 5 tasks to get under it. |
| `power.target` | 0.8 | Used only to report how many tasks a verdict would need. |

## Tasks, groups and privacy

A **group** is one project an instance runs on. A **task** is a frozen starting state
within it — a vault and inbox snapshot — run the same way each time. The ledger is in a
public repository, so `record` stores groups and tasks under opaque ids (`g-…`, `t-…`,
hashes of the names), never the names. `split <name>` shows the id and which side it is on.

**Keeping held-out data away from improvement work is not something this repository can
do on its own.** The split says which groups are held out, and
`devSplitOnly()` in `src/eval/harness-gate/split.ts` is the filter any reader that feeds
improvement work must apply; keeping the held-out runs' raw telemetry out of those workers'
reach is access control on wherever that telemetry is stored.

## Scoring a harness

```bash
npm run harness-gate -- version            # the working tree's harness version
npm run harness-gate -- split <project>    # held out or dev
npm run harness-gate -- status             # what the ledger holds, and what a verdict needs
# check out the harness to score, run it on a held-out task, then:
npm run harness-gate -- record --group <project> --task <snapshot> --vault <vault after the run>
npm run harness-gate -- check --base origin/main   # the verdict CI gives
```

Run each held-out task `repeats.baselinePerTask` times on the baseline and
`repeats.candidatePerTask` times on the candidate, record every run, and commit the ledger
lines with the candidate (appending only).

## What a pass does not mean

A pass says the candidate scored higher on held-out tasks than the baseline, by more than
noise, on a metric that measures what `src/eval/golden-set.ts` knows how to look for. It
does not say the trees are more useful to a person — that is still the human-acceptance
layer in [evaluating-ost-agent.md](evaluating-ost-agent.md). And whoever writes the ledger
can write false scores; the append-only check stops history being rewritten, not a new line
being invented. Scores should come from an evaluator that improvement workers cannot drive.
