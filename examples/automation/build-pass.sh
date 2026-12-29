#!/usr/bin/env bash
#
# Run one unattended BUILD pass against a vault: read the tree, find the solutions the
# tree's own gate permits, build one, and report.
#
# This is the counterpart to autonomous-pass.sh and the inverse of it in every way that
# matters. The discovery pass may write the tree and may not touch the world; this pass
# may write the world and may not touch the tree. Neither inversion is decoration:
#
#   - autonomous-pass.sh grants the nine append-only `ost_*` write tools and denies
#     Bash/Edit/Write, so a discovery pass cannot build.
#   - this script grants Bash/Edit/Write against the CODE repo and denies every `ost_*`
#     tool that writes, so a build pass cannot quietly re-frame the opportunity it failed
#     to build. A builder that can edit its own spec is not being held to it.
#
# **The permits are the whole point, and there are two of them.**
#
#   - `ost-agent gate <solution>` exits non-zero unless a solution has an assumption test
#     with a recorded result, and recording a result is human-only by construction
#     (`ost-agent result`) — the agent has no argument that expresses it. This is the
#     "worth building" permit and nothing here weakens it.
#   - `ost-agent buildable <solution>` clears when a test beneath it names an INSTRUMENT —
#     one spec-file command — that has been observed FAILING against this repository. This
#     is the "defined well enough to build" permit. It is not a judgement and does not
#     pretend to be one: an exit code was watched, and that is all it claims.
#
# So this script still cannot talk itself into building something nobody defined. What it
# can now do is build something a discovery pass defined precisely enough to be wrong
# about — which is the state the product's own vault was stuck outside of, at 243
# solutions, 243 prose tests, and zero build candidates for the loop's whole life.
#
# The red-before-green rule is what keeps the second permit honest: an instrument that
# passes on its first run is refused rather than recorded, so a test that could never fail
# cannot become a permit. The agent stakes a falsifiable prediction; the repository answers
# it. A solution that clears only this permit has been *specified*, not *validated*, and
# the prompt below is required to say so in its report.
#
# A consequence worth stating because it is the reason this is affordable to run hourly:
# **the buildability decision is mechanical and costs no model call.** The preflight below
# is grep, the CLI's own gate, and the candidate's own instrument re-run once against the
# repository. Claude is invoked only when the gate has already let something through AND
# that instrument still fails today, so a tree with nothing tested is scanned for pennies
# rather than reasoned about for dollars — and a tree whose work is already done costs one
# test run instead of a whole pass.
#
# Usage:
#   OST_AGENT_DIR=/path/to/OST-Agent  examples/automation/build-pass.sh  /path/to/vault
#
# The vault is READ. The repo at $OST_AGENT_DIR is what gets built and committed.
#
# Environment:
#   OST_BUILD_CADENCE_SECONDS  minimum gap between firings (default 3600)
#   OST_BUILD_STATE            where the cadence stamp and lock live (default
#                              ~/.local/state/ost-build-loop). MUST be outside the vault:
#                              the discovery loop's `loop start` refuses a dirty tree, so
#                              build-loop state written inside the vault would wedge
#                              discovery after the first firing.
#   OST_BUILD_REPORT           file this pass writes its one-paragraph report to
#   OST_BUILD_LOCK_TTL_MINUTES a lock older than this is treated as a dead firing (60)
#   OST_TELEMETRY_ROOTS        colon-separated telemetry directories this pass's worker must
#                              not rewrite: other OST instances' vaults or their run logs.
#                              Each is snapshotted before the worker runs, denied to its Edit
#                              and Write tools, and compared afterwards; anything rewritten,
#                              truncated or deleted stops the ship. Unset means no roots.
#
# What this helper needs from the machine it runs on. `ost-agent helper-preflight`
# checks these before you install it, so a machine that cannot run this says so
# up front rather than at the line that first reaches for something absent.
# ost-requires: interpreter bash — arrays, process substitution and ${BASH_SOURCE}
# ost-requires: command node — runs dist/ost-agent.mjs, which is the whole CLI
# ost-requires: command claude — the Claude Code CLI is the reasoning half of the pass
# ost-requires: command git — records instrument observations and inspects node history
# ost-requires: command date — the cadence stamp and the inbox note's timestamp
# ost-requires: command mktemp — the MCP config and the prompt file
# ost-requires: command mkdir — the state directory and the atomic overlap lock
# ost-requires: command chmod — makes the `await` shim executable before it is on PATH
# ost-requires: command rm — releases the lock and clears the temp files
# ost-requires: command mv — swaps the rewritten stuck-target table into place
# ost-requires: command cat — reads the report, the stamp and the prompt back
# ost-requires: command grep — narrows candidates and parses the CLI's own output
# ost-requires: command sed — trims the health-report and permit-refusal lines
# ost-requires: command awk — looks up and rewrites the stuck-target table
# ost-requires: command tr — slugs the inbox filename and strips wc's padding
# ost-requires: command cut — truncates the inbox slug
# ost-requires: command wc — counts pending and buildable candidates
# ost-requires: command sort — -u over the candidate list
# ost-requires: command find — ages the lock directory for the TTL check
# ost-requires: command basename — turns node paths back into node titles
# ost-requires: command head — takes the first line of a report or a match
# ost-requires: command dirname — resolves OST_AGENT_DIR from ${BASH_SOURCE[0]}
set -uo pipefail

VAULT_DIR="${1:-.}"
OST_AGENT_DIR="${OST_AGENT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
CLI="$OST_AGENT_DIR/dist/ost-agent.mjs"

STATE="${OST_BUILD_STATE:-$HOME/.local/state/ost-build-loop}"
CADENCE="${OST_BUILD_CADENCE_SECONDS:-3600}"
LOCK_TTL_MINUTES="${OST_BUILD_LOCK_TTL_MINUTES:-60}"
REPORT="${OST_BUILD_REPORT:-$STATE/last-report.txt}"

mkdir -p "$STATE"
VAULT_DIR="$(cd "$VAULT_DIR" && pwd)"

# ---------------------------------------------------------------------------
# The waiting affordance, put on PATH before anything else this pass does.
#
# Eight times across seven sessions this loop wrote `sleep 45; gh pr checks 17`
# and was refused, and was told what to write instead every single time. The
# corrections ledger below now carries that message forward, but a remembered
# remedy still loses to a shorter one: the guard's own until-loop costs ~1.5-2x
# the call it replaces once it has to show the output too (measured in
# `test/loop/wait-primitive-affordance.test.ts`).
#
# So the remedy is installed rather than only described. `await '<condition>'`
# is five characters plus quoting — shorter than `sleep 45; ` on all three of
# the shapes this loop has actually been refused for — and it is a plain `sh`
# script, so it costs nothing to start and cannot go stale against a bundle
# path. Rendered fresh each firing so it tracks the CLI it shipped with.
#
# A failure here is not fatal: the session simply gets the prose remedy it
# already had, which is the state every previous firing ran in.
# ---------------------------------------------------------------------------
SHIM_DIR="$STATE/bin"
mkdir -p "$SHIM_DIR"
if node "$CLI" wait-shim >"$SHIM_DIR/await.tmp" 2>/dev/null && [ -s "$SHIM_DIR/await.tmp" ]; then
  chmod +x "$SHIM_DIR/await.tmp" && mv "$SHIM_DIR/await.tmp" "$SHIM_DIR/await"
else
  rm -f "$SHIM_DIR/await.tmp"
  echo "build-pass: could not render the await shim; this pass falls back to the prose remedy" >&2
fi
PATH="$SHIM_DIR:$PATH"
export PATH

# The report file is the pass's only channel to the operator. Write it on every exit path
# — a firing that decided not to fire is still something the operator asked to hear about,
# and a silent no-op is indistinguishable from a loop that has died.
#
# The lineage prefix: the Outcome→…→solution path, arrow-separated, at the very
# head of the report. Empty until a target is chosen, and that is the design
# rather than an initialisation detail — most firings build nothing, and a
# root-only prefix on twenty reports out of twenty-one teaches the operator to
# skip the first line. An arrow prefix therefore MEANS "this pass touched a
# specific node", which is a fact worth a line only because it is not always
# there. Naming the next candidate instead was the other option and is the same
# defect this loop has already shipped once: a node in the report that the pass
# never touched.
LINEAGE=""

report() {
  if [ -n "$LINEAGE" ]; then
    printf '%s\n\n%s\n' "$LINEAGE" "$1" >"$REPORT"
  else
    printf '%s\n' "$1" >"$REPORT"
  fi
}

# Put the lineage back on a report the MODEL wrote. `report()` cannot do it: the
# prompt tells the model to Write the file itself, which replaces whatever was
# there. Idempotent by inspection — a second call finds the prefix already
# present and leaves it — because the postflight below rewrites the report on one
# branch and would otherwise double it.
prefix_lineage() {
  [ -n "$LINEAGE" ] || return 0
  [ -s "$REPORT" ] || return 0
  case "$(head -1 "$REPORT")" in "$LINEAGE") return 0 ;; esac
  printf '%s\n\n%s\n' "$LINEAGE" "$(cat "$REPORT")" >"$REPORT"
}

# ---------------------------------------------------------------------------
# Cadence gate.
#
# Deliberately NOT `ost-agent loop due`. That machinery is per-vault and single-tenant:
# one lock, one cadence stamp, one spend window, all keyed to the vault directory. Two
# loops sharing it would each see the other's firing as their own and each would consume
# the other's window. This loop keeps its own stamp, outside the vault, and leaves the
# vault's loop state entirely to the discovery pass that owns it.
# ---------------------------------------------------------------------------
NOW="$(date +%s)"
STAMP="$STATE/last-fired"
if [ -f "$STAMP" ]; then
  LAST="$(cat "$STAMP" 2>/dev/null || echo 0)"
  case "$LAST" in ''|*[!0-9]*) LAST=0 ;; esac
  ELAPSED=$(( NOW - LAST ))
  if [ "$ELAPSED" -lt "$CADENCE" ]; then
    # Not due. Exit 0 and write no report: this is a tick, not a firing, and notifying
    # here would put a banner on screen every time the timer merely ticked.
    exit 0
  fi
fi

# ---------------------------------------------------------------------------
# Overlap lock. `mkdir` is the atomic primitive available in POSIX sh — test-then-create
# on a file is a race this loop would lose roughly once a day.
# ---------------------------------------------------------------------------
LOCK="$STATE/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +"$LOCK_TTL_MINUTES" 2>/dev/null)" ]; then
    echo "build-pass: breaking a lock older than ${LOCK_TTL_MINUTES}m — prior firing assumed dead" >&2
    rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null || { echo "build-pass: could not take lock" >&2; exit 15; }
  else
    # A live firing is still running. Normal for a timer that ticks faster than a build
    # takes; not an error and not worth a notification.
    exit 0
  fi
fi
echo "$$" >"$LOCK/pid" 2>/dev/null || true
trap 'rm -rf "$LOCK"' EXIT

# ---------------------------------------------------------------------------
# The measurement is taken with tools the worker cannot have rebuilt.
#
# The worker below is granted Bash/Edit/Write against $OST_AGENT_DIR, and $CLI is
# a file in that repository: by the time this script ships, the bundle on disk is
# whatever the worker's branch built. A `ship` or a tamper check run from it would
# be the worker grading itself. So the CLI is copied NOW, before any model call,
# and its hash is held in this shell's memory, which no child process can write.
# Every check that decides whether to merge runs from the copy, and only after
# the copy is re-hashed and matches.
#
# The same holds for telemetry. Each root in OST_TELEMETRY_ROOTS (other OST
# instances' vaults or run logs) is snapshotted here, the snapshot's hash kept in
# memory, the roots denied to the worker's Edit/Write below, and the snapshot
# compared before anything ships. See src/telemetry/sealed-log.ts for what that
# comparison catches and the one thing it cannot.
# ---------------------------------------------------------------------------
file_sha() {
  node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1" 2>/dev/null
}
TRUSTED_CLI="$STATE/trusted-cli.mjs"
TRUSTED_CLI_SHA=""
# Copied by node, which this script already needs, rather than by `cp`.
if node -e 'require("fs").copyFileSync(process.argv[1], process.argv[2])' "$CLI" "$TRUSTED_CLI" 2>/dev/null; then
  TRUSTED_CLI_SHA="$(file_sha "$TRUSTED_CLI")"
fi
TELEMETRY_SNAPSHOT="$STATE/telemetry-snapshot.json"
TELEMETRY_SNAPSHOT_SHA=""
TELEMETRY_DENY=""
TELEMETRY_ROOT_LIST=()
if [ -n "${OST_TELEMETRY_ROOTS:-}" ]; then
  IFS=':' read -r -a TELEMETRY_ROOT_LIST <<<"$OST_TELEMETRY_ROOTS"
  for root in "${TELEMETRY_ROOT_LIST[@]}"; do
    [ -n "$root" ] || continue
    root="${root%/}"
    # `//` makes the rule an absolute path in Claude Code's permission syntax, and
    # an Edit rule covers every built-in tool that writes a file, Write included.
    TELEMETRY_DENY="${TELEMETRY_DENY},Edit(/${root}/**)"
  done
  if [ -n "$TRUSTED_CLI_SHA" ] \
    && node "$TRUSTED_CLI" telemetry snapshot "${TELEMETRY_ROOT_LIST[@]}" --out "$TELEMETRY_SNAPSHOT" >/dev/null 2>&1; then
    TELEMETRY_SNAPSHOT_SHA="$(file_sha "$TELEMETRY_SNAPSHOT")"
  fi
fi
# The trusted copy and the snapshot are denied to the worker too. A worker that
# edits them anyway is caught by the hashes above; the denial makes it say so.
TELEMETRY_DENY="${TELEMETRY_DENY},Edit(/${TRUSTED_CLI}),Edit(/${TELEMETRY_SNAPSHOT})"

# Empty when everything holds; otherwise the sentence that says why nothing ships.
telemetry_guard() {
  if [ -z "$TRUSTED_CLI_SHA" ] || [ "$(file_sha "$TRUSTED_CLI")" != "$TRUSTED_CLI_SHA" ]; then
    printf 'the copy of the CLI taken before the worker ran is missing or changed, so nothing this pass measured can be trusted to decide a merge'
    return
  fi
  [ "${#TELEMETRY_ROOT_LIST[@]}" -gt 0 ] || return 0
  if [ -z "$TELEMETRY_SNAPSHOT_SHA" ] || [ "$(file_sha "$TELEMETRY_SNAPSHOT")" != "$TELEMETRY_SNAPSHOT_SHA" ]; then
    printf 'the telemetry snapshot taken before the worker ran is missing or changed, so the telemetry roots cannot be shown intact'
    return
  fi
  local out
  if ! out="$(node "$TRUSTED_CLI" telemetry compare --snapshot "$TELEMETRY_SNAPSHOT" 2>&1)"; then
    printf 'telemetry another instance recorded was rewritten during this pass: %s' "$(printf '%s' "$out" | tr '\n' ' ')"
    return
  fi
  # Appends are not refused (an instance can legitimately log while this runs),
  # but they are never silent: a build worker writing telemetry is a finding.
  if printf '%s' "$out" | grep -qE '^  (appended|new) '; then
    TELEMETRY_NOTE="Telemetry changed during this pass without being rewritten: $(printf '%s' "$out" | grep -E '^  (appended|new) ' | tr '\n' ' ')"
  fi
}
TELEMETRY_NOTE=""

cd "$VAULT_DIR" || { report "Build loop could not enter the vault at $VAULT_DIR. Nothing ran."; exit 1; }

# ---------------------------------------------------------------------------
# Inherited-tree build check, before ANY work is planned on the repository.
#
# A merge conflict once got committed into src/cli/index.ts, and the run that
# inherited it formed a plan, began work, and only then discovered the repo did
# not compile. The expensive part was not the conflict; it was everything spent
# before anyone asked whether the foundation was sound.
#
# This sits BEFORE the instrument preflight on purpose, not just before the
# model call: `verify` runs the repo's own test runner, and every instrument
# run against a repository that cannot compile comes back red — a false red,
# recorded into the vault as a build permit nobody issued. On a broken repo
# this loop would manufacture up to VERIFY_CAP bogus permits per firing and
# then spend a model call on one of them.
#
# The stamp is written before the refusal exits: a broken repo has consumed its
# window, same as a crashing build — retrying every tick turns a bug into a
# bill, and the repo will not have fixed itself in ninety seconds.
# ---------------------------------------------------------------------------
if ! BUILD_CHECK="$(node "$CLI" build-check --repo "$OST_AGENT_DIR" 2>&1)"; then
  echo "$NOW" >"$STAMP"
  report "Build loop refused this firing: the repository it inherited does not build, so there is nothing sound to plan work on. $BUILD_CHECK No instrument was run and no model call was spent — a test run against a repo that cannot compile records a false red, and a false red is a build permit nobody issued. Fix or revert the named commit and the next firing proceeds normally."
  exit 0
fi

# ---------------------------------------------------------------------------
# Preflight: which solutions does the tree's own gate permit? No model call.
#
# `## Results` on an AssumptionTest is the marker `hasRecordedResult` reads to clear
# `gateSolution` (src/ost/headings.ts). It is refused at the MCP boundary, so no agent
# can author one — which is exactly why it is trustworthy as a build permit. The grep
# below only narrows the candidate set; `ost-agent gate` is what actually decides, so
# this script never re-implements the rule it is enforcing.
# ---------------------------------------------------------------------------
CANDIDATES="$STATE/candidates.txt"
: >"$CANDIDATES"

while IFS= read -r test_file; do
  [ -n "$test_file" ] || continue
  grep -q '^type: AssumptionTest' "$test_file" 2>/dev/null || continue
  test_title="$(basename "$test_file" .md)"
  # Which Solution links to this test? The parent links to the child by wikilink.
  while IFS= read -r sol_file; do
    [ -n "$sol_file" ] || continue
    grep -q '^type: Solution' "$sol_file" 2>/dev/null || continue
    basename "$sol_file" .md >>"$CANDIDATES"
  done < <(grep -Fl "[[$test_title]]" -- *.md 2>/dev/null)
done < <(grep -l '^## Results' -- *.md 2>/dev/null)

BUILDABLE="$STATE/buildable.txt"
: >"$BUILDABLE"
if [ -s "$CANDIDATES" ]; then
  while IFS= read -r sol; do
    [ -n "$sol" ] || continue
    if node "$CLI" gate "$sol" --vault . >/dev/null 2>&1; then
      printf '%s\n' "$sol" >>"$BUILDABLE"
    fi
  done < <(sort -u "$CANDIDATES")
fi

# ---------------------------------------------------------------------------
# The second permit, and the reason this loop stopped starving.
#
# `gate` above asks whether a solution is WORTH building — a human's recorded
# result, and still human-only. `buildable` asks whether it is DEFINED: does some
# test beneath it name a command that has been observed failing against this very
# repository? A red instrument is a build permit and a definition of done in one
# object, which is what makes it safe to act on without a person in the loop —
# nobody's judgement is being simulated, only an exit code that was watched.
#
# Both permits are honoured and neither is weakened. A solution cleared by either
# is a solution somebody can start on; the prompt below is told which permit it
# arrived under, because they mean different things and license different work.
#
# **This loop runs the instruments itself, and that is the step that makes the
# whole thing autonomous.** Discovery writes a test naming a command; somebody has
# to run it before anyone knows whether it fails. That somebody is this block: it
# is mechanical, it needs no judgement, and it costs no model call. Leaving it to
# a person would have put a human back in the middle of the one path that was
# supposed to no longer need one — the loop would report "nothing is verified"
# forever and ask the operator to go do it, which is exactly the notification
# this rewrite exists to stop sending.
#
# Two containment rules, both deliberate:
#
#   1. **Never the model.** `verify` runs here in the preflight and again in the
#      postflight, both outside the `claude` invocation. The model is told not to
#      run it. An observation the model could author at will is a build it
#      authorized itself, and the reserved-heading guard that stops the MCP
#      surface writing one is worth nothing if the shell hands it over anyway.
#   2. **Capped per firing, and the cap is announced.** Each verify spawns the
#      repo's test runner, so an uncapped sweep over a few hundred instrumented
#      tests would turn an hourly loop into a permanent one. What was skipped is
#      named in the report rather than silently dropped.
#
# Two more rules, both from 2026-12 and both about what a repeat run costs:
#
#   3. **Least recently checked first.** The pending list used to be read in tree
#      order, so the cap took the same first eight every firing and the rest were
#      never run. `CHECKED` records when each test was last run (outside the
#      vault: a check is not a tree fact), and `--checked-log` rotates the list so
#      every pending test gets its turn.
#   4. **A repeat writes nothing.** `verify` no longer appends a line that says
#      exactly what the last one said; it prints "unchanged on" instead, the node
#      file is untouched, and so there is nothing to stage or commit.
# ---------------------------------------------------------------------------
VERIFY_CAP="${OST_BUILD_VERIFY_CAP:-8}"
PENDING="$STATE/pending-verification.txt"
CHECKED="$STATE/verify-last-checked.tsv"
node "$CLI" buildable --pending --checked-log "$CHECKED" --vault . 2>/dev/null >"$PENDING" || : >"$PENDING"
PENDING_COUNT="$(wc -l <"$PENDING" | tr -d ' ')"
VERIFIED=0
UNCHANGED=0
NEWLY_RED=0

if [ "$PENDING_COUNT" -gt 0 ]; then
  while IFS= read -r test_title; do
    [ -n "$test_title" ] || continue
    [ "$VERIFIED" -lt "$VERIFY_CAP" ] || break
    VERIFIED=$(( VERIFIED + 1 ))
    # Recorded before the run, declined runs included: a test that refuses every
    # time must still go to the back of the queue, or it holds a slot forever.
    printf '%s\t%s\n' "$(date +%s)" "$test_title" >>"$CHECKED" 2>/dev/null || true
    # A verify that refuses (green on its first run — a test that could never
    # fail) is information, not an error: it means discovery wrote a test that
    # measures nothing, and the tree keeps no observation for it. Logged and
    # stepped over, because one bad test must not stop the firing.
    if VERIFY_OUT="$(node "$CLI" verify "$test_title" --repo "$OST_AGENT_DIR" --vault . 2>&1)"; then
      case "$VERIFY_OUT" in
        "unchanged on"*) UNCHANGED=$(( UNCHANGED + 1 )) ;;
        *"**red**"*) NEWLY_RED=$(( NEWLY_RED + 1 )) ;;
      esac
      # Staged one file at a time, by the exact name this loop just wrote. The
      # discovery loop may be mid-firing in the same vault — the two hold
      # separate locks and neither waits on the other — so a blanket `add -A`,
      # or even `add -- '*.md'`, would commit a stranger's in-flight work under
      # this loop's message. Naming the file keeps the commit to what this pass
      # actually did.
      git -C "$VAULT_DIR" add -- "${test_title}.md" >/dev/null 2>&1 || true
    else
      echo "build-pass: verify declined \"$test_title\": $VERIFY_OUT" >&2
    fi
  done <"$PENDING"

  # Keep the check log to one line per test. Appending is what makes a crash
  # mid-loop safe; this rewrite only drops lines a later line already overrides.
  if [ -s "$CHECKED" ]; then
    awk -F'\t' 'NF >= 2 { t = $0; sub(/^[^\t]*\t/, "", t); last[t] = $1 } END { for (t in last) print last[t] "\t" t }' \
      "$CHECKED" >"$CHECKED.tmp" 2>/dev/null && mv "$CHECKED.tmp" "$CHECKED" || rm -f "$CHECKED.tmp"
  fi

  # The observations are tree writes, and the vault must be clean when this exits
  # or the discovery loop's `loop start` refuses its next firing.
  if [ -n "$(git -C "$VAULT_DIR" diff --cached --name-only 2>/dev/null)" ]; then
    git -C "$VAULT_DIR" -c user.name="ost-build-loop" -c user.email="build@localhost" \
      commit -q -m "chore(instruments): record $(( VERIFIED - UNCHANGED )) observation(s) from the build loop" >/dev/null 2>&1 || true
  fi
fi

INSTRUMENTED="$STATE/instrumented.txt"
: >"$INSTRUMENTED"
# stdout only, and stdout is titles only (`src/cli/index.ts`). Every line is then
# put back through `buildable <title>` before it is believed. That second check
# is not redundant: a list this script mis-parses becomes the TARGET string the
# model is told it may build, and the observed failure was exactly that — the
# advisory sentence "nothing is buildable…" was read as a solution title and
# handed to a build pass, which is a permit invented by a `grep`. A title that
# does not survive its own permit check is a parse error, not a build candidate.
node "$CLI" buildable --vault . 2>/dev/null >"$INSTRUMENTED" || true

if [ -s "$INSTRUMENTED" ]; then
  while IFS= read -r sol; do
    [ -n "$sol" ] || continue
    node "$CLI" buildable "$sol" --vault . >/dev/null 2>&1 || {
      echo "build-pass: ignoring unparseable candidate: $sol" >&2
      continue
    }
    grep -Fxq "$sol" "$BUILDABLE" 2>/dev/null || printf '%s\n' "$sol" >>"$BUILDABLE"
  done <"$INSTRUMENTED"
fi

NODE_COUNT="$(node "$CLI" check --vault . 2>&1 | grep -oE '[0-9]+ node' | grep -oE '[0-9]+' | head -1)"
NODE_COUNT="${NODE_COUNT:-unknown}"
BUILD_COUNT="$(wc -l <"$BUILDABLE" | tr -d ' ')"

# Record the firing now, not at the end. A pass that crashes has still consumed its
# window; retrying a crashing build every tick is how a loop turns a bug into a bill.
echo "$NOW" >"$STAMP"

# The stuck-target table, explained where it is used below the candidate loop.
# Defined here because the spec-first picker keys its own attempts into it too.
STUCK_THRESHOLD="${OST_BUILD_STUCK_THRESHOLD:-2}"
STUCK_FILE="$STATE/stuck.txt"
[ -f "$STUCK_FILE" ] || : >"$STUCK_FILE"

stuck_lookup() {
  awk -F '\t' -v t="$1" '$1==t{print $2"\t"$3; exit}' "$STUCK_FILE" 2>/dev/null
}

stuck_clear() {
  [ -s "$STUCK_FILE" ] || return 0
  awk -F '\t' -v t="$1" '$1!=t' "$STUCK_FILE" >"$STUCK_FILE.tmp" 2>/dev/null \
    && mv "$STUCK_FILE.tmp" "$STUCK_FILE" || rm -f "$STUCK_FILE.tmp"
}

# ---------------------------------------------------------------------------
# Spec-first: the step that ends the build deadlock.
#
# Discovery is told to name a spec that does not exist yet, so a fresh test is
# observed `no-spec`, and a `no-spec` line is deliberately NOT a red: a missing
# file fails identically for every question anyone could write on it, so it
# mints no permit. That rule is right and it stays. What was missing was anyone
# allowed to write the file. Discovery may write the tree and not the repo; the
# builder was only ever started on a red permit. So every instrumented test sat
# at `no-spec`, nothing was buildable, and this loop reported "built nothing"
# every hour from 2026-09-07 to 2026-12-28 without shipping a line.
#
# So when nothing carries a red permit, the loop takes the oldest test held up
# only by an unwritten spec and has a model write THAT ONE FILE, on a fresh
# branch off main. Then the shell — never the model — checks that exactly that
# file changed, commits it, and runs `verify`. Only a spec that fails on an
# assertion is recorded red, and only that red becomes a permit: the ordinary
# one, confirmed the ordinary way, built on the same branch by the ordinary
# build pass. A spec that passes on arrival is refused by verify's first-run
# green rule, and one that loads nothing is `no-spec` again; either way the
# attempt is kept on its branch for reading, main is untouched, and the test
# goes to the back of the queue. Test-first is the point: the spec exists and
# is observed failing before any code is written against it, and the builder
# is refused a ship if the spec it was measured against has changed.
#
# `spec-first.tsv` remembers which branch holds which spec, so a build that
# does not ship in the same firing resumes on that branch next time instead of
# branching off a main that has never seen the spec.
# ---------------------------------------------------------------------------
SPEC_FIRST_FILE="$STATE/spec-first.tsv"
[ -f "$SPEC_FIRST_FILE" ] || : >"$SPEC_FIRST_FILE"

spec_first_lookup() {
  awk -F '\t' -v s="$1" '$1==s{print; exit}' "$SPEC_FIRST_FILE" 2>/dev/null
}

spec_first_forget() {
  [ -s "$SPEC_FIRST_FILE" ] || return 0
  awk -F '\t' -v s="$1" '$1!=s' "$SPEC_FIRST_FILE" >"$SPEC_FIRST_FILE.tmp" 2>/dev/null \
    && mv "$SPEC_FIRST_FILE.tmp" "$SPEC_FIRST_FILE" || rm -f "$SPEC_FIRST_FILE.tmp"
}

SPEC_FIRST_SOL=""
SPEC_FIRST_TEST=""
SPEC_FIRST_PATH=""
SPEC_FIRST_BRANCH=""
SPEC_FIRST_COMMIT=""
SPEC_FIRST_AUTHOR_REPORT=""
SPEC_FIRST_WAITING=0
SPEC_FIRST_STUCK=0

# Pick the oldest `no-spec` test whose spec this loop has not already failed to
# write twice with the test unchanged. Keyed "spec-first: <test>" in the stuck
# table so it can never collide with a solution's own build attempts.
pick_spec_first() {
  SPEC_FIRST_LIST="$STATE/spec-first-candidates.txt"
  node "$CLI" buildable --spec-first --vault . 2>/dev/null >"$SPEC_FIRST_LIST" || : >"$SPEC_FIRST_LIST"
  while IFS=$'\t' read -r sf_sol sf_test sf_path; do
    [ -n "$sf_sol" ] && [ -n "$sf_test" ] && [ -n "$sf_path" ] || continue
    SPEC_FIRST_WAITING=$(( SPEC_FIRST_WAITING + 1 ))
    [ -z "$SPEC_FIRST_SOL" ] || continue
    sf_fp="$(git -C "$VAULT_DIR" log -1 --format=%H -- "${sf_test}.md" 2>/dev/null || echo none)"
    sf_attempts=""
    sf_prev_fp=""
    IFS=$'\t' read -r sf_attempts sf_prev_fp < <(stuck_lookup "spec-first: $sf_test") || true
    case "$sf_attempts" in ''|*[!0-9]*) sf_attempts=0 ;; esac
    if [ "$sf_attempts" -ge "$STUCK_THRESHOLD" ] && [ "$sf_prev_fp" = "$sf_fp" ]; then
      SPEC_FIRST_STUCK=$(( SPEC_FIRST_STUCK + 1 ))
      continue
    fi
    SPEC_FIRST_SOL="$sf_sol"
    SPEC_FIRST_TEST="$sf_test"
    SPEC_FIRST_PATH="$sf_path"
  done <"$SPEC_FIRST_LIST"
}

[ "$BUILD_COUNT" -eq 0 ] && pick_spec_first

if [ "$BUILD_COUNT" -eq 0 ] && [ -z "$SPEC_FIRST_SOL" ]; then
  # ------------------------------------------------------------------------
  # Nothing to build. What this says — and what it deliberately does NOT say.
  #
  # This report used to end by telling the operator to go run an assumption test
  # and file a result. That was wrong in two ways and it went out hourly. It
  # asked a person to do tree work from a loop that is not allowed to touch the
  # tree, and it named the one unblock that needs a human while the loop was
  # sitting on a path that needs nobody — a test with an instrument becomes a
  # build permit the moment something runs it, and the block above now does.
  #
  # So the rule for this branch: report the BUILD loop's state, name whichever
  # machine is going to change it, and ask the operator for nothing. A human's
  # recorded result is still the stronger permit and still worth having, but it
  # is discovery's business to surface that, not a build loop's, and an hourly
  # banner asking for it is how an operator learns to ignore this channel.
  # ------------------------------------------------------------------------
  # `unknown` rather than 0 when the read fails, and the branches below test for
  # it. Defaulting a failed measurement to zero is how a loop ends up reporting
  # "everything currently defined has been built" on the strength of a grep that
  # matched nothing — a confident sentence with no observation behind it, which
  # is the failure this whole codebase is about.
  UNINSTRUMENTED="$(node "$CLI" debt --vault . 2>/dev/null | grep -oE '[0-9]+ with tests that are prose only' | grep -oE '^[0-9]+' | head -1)"
  UNINSTRUMENTED="${UNINSTRUMENTED:-unknown}"

  if [ "$SPEC_FIRST_WAITING" -gt 0 ]; then
    # Every test held up by a missing spec has already had its spec attempted
    # STUCK_THRESHOLD times with the test unchanged. Not "no action needed":
    # nothing will move until discovery rewords those tests, so it is named.
    report "Build loop built nothing. ${SPEC_FIRST_WAITING} test(s) still name a spec nobody has written, and this loop has already tried to write each one ${STUCK_THRESHOLD} times without the test changing in between, so it has stopped spending on them. The loop left a note in the vault inbox saying why. Those tests move again when discovery rewords one, and the loop retries it on the next firing after it changes."
  elif [ "$VERIFIED" -gt 0 ]; then
    SKIPPED=$(( PENDING_COUNT - VERIFIED ))
    CAP_NOTE=""
    [ "$SKIPPED" -gt 0 ] && CAP_NOTE=" ${SKIPPED} more are queued for the next firing (cap ${VERIFY_CAP} per pass, least recently checked first)."
    [ "$UNCHANGED" -gt 0 ] && CAP_NOTE="${CAP_NOTE} ${UNCHANGED} answered exactly as last time, so nothing new was recorded for them."
    report "Build loop ran ${VERIFIED} instrument(s) and built nothing this pass. None of them came back red against a solution that still needs building, so there was no definition of done to work to.${CAP_NOTE} Nothing is required of you: discovery keeps writing tests and this loop keeps running them, and the first one that fails becomes a build on the next firing."
  elif [ "$UNINSTRUMENTED" = "unknown" ]; then
    report "Build loop ran and built nothing, and could not read how much of the tree is still prose only — 'ost-agent debt' did not report a count. Nothing was verified and nothing was built. This is a loop problem rather than a tree problem, so it is worth a look at the log; no tree work is being asked of you."
  elif [ "$UNINSTRUMENTED" -gt 0 ]; then
    # ----------------------------------------------------------------------
    # This branch used to end "The discovery loop is working through exactly
    # that queue ... No action needed", hourly, and it was never checked against
    # anything. It went out for 21 hours while discovery had not fired once,
    # parked over its spend ceiling. A reassurance nobody measured is worse than
    # no reassurance: it spends the operator's trust in this channel to hide the
    # one fact they needed.
    #
    # So the claim is now made only when it is true, and `ost-agent loop health`
    # is what makes it checkable. That is a READ-ONLY reporter, deliberately not
    # `loop due` — `due` answers "may I fire?", which is the discovery loop's
    # question, single-tenant, and not this loop's to ask.
    # ----------------------------------------------------------------------
    HEALTH="$(node "$CLI" loop health --vault . 2>/dev/null)"
    BLOCKED="$(printf '%s\n' "$HEALTH" | grep '^blocked:' | sed 's/^blocked: //')"
    LAST_MIN="$(printf '%s\n' "$HEALTH" | grep -oE '\(([0-9]+) minute' | grep -oE '[0-9]+' | head -1)"
    STALLED="$(printf '%s\n' "$HEALTH" | grep '^stalled:' | sed 's/^stalled: //')"
    # Three missed firings at discovery's hourly cadence. Long enough not to fire
    # on an ordinary gap, short enough that a dead loop is named the same day.
    QUIET_AFTER_MIN=180

    QUEUE="${UNINSTRUMENTED} solution(s) across ${NODE_COUNT} nodes still have tests that are prose only — no command to run, so nothing that can fail."

    if [ -n "$BLOCKED" ]; then
      report "Build loop ran and built nothing, because nothing is defined yet. ${QUEUE} The discovery loop that would fix that is NOT running: ${BLOCKED}. Nothing will reach this loop until discovery fires again, so the queue will not move on its own."
    elif [ -n "$LAST_MIN" ] && [ "$LAST_MIN" -gt "$QUIET_AFTER_MIN" ]; then
      report "Build loop ran and built nothing, because nothing is defined yet. ${QUEUE} The discovery loop that would fix that has not fired in ${LAST_MIN} minutes, which is longer than its cadence — it is not currently working the queue, whatever is stopping it.${STALLED:+ Stall signal: ${STALLED}.} Worth a look at the discovery log."
    else
      report "Build loop ran and built nothing, because nothing is defined yet. ${QUEUE} The discovery loop is firing on schedule and working that queue, and this loop will pick each one up automatically once it has a runnable test. No action needed."
    fi
  else
    report "Build loop ran and built nothing. Nothing is pending verification and no solution is waiting on a definition of done, which on a tree of ${NODE_COUNT} nodes means everything currently defined has been built. New work reaches this loop when discovery writes the next test. No action needed."
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# Something is buildable — according to observations recorded on earlier days.
# Confirm the top candidate against the repository AS IT IS NOW before spending a
# model call on it.
#
# Why this exists: the preflight above only verifies tests nobody has run yet
# (`buildable --pending` skips anything already observed), so once an instrument
# is recorded red it is never re-run. Anything that turns it green from outside
# this loop — a branch merged, a fix that landed under someone else's PR — leaves
# a permit that still reads live. On 2026-08-06 this loop spent a full pass on a
# solution whose instrument had been green for 17 minutes: the builder arrived,
# found its definition of done already met, and there was nothing to build.
#
# `buildable --repo` runs the command and refuses with SPENT when it passes. It
# records nothing, so the green is filed here by `verify` — in the shell, outside
# the model, same as every other observation this loop writes.
# ---------------------------------------------------------------------------
# Only SPENT disqualifies a candidate. BLOCKED does not, and the difference is
# load-bearing: this list holds solutions cleared by EITHER permit, and one
# cleared by `gate` — a human's recorded result — legitimately has no red
# instrument for `buildable` to clear. Dropping those would quietly narrow this
# loop to the mechanical permit and strand every solution a person vouched for.
#
# ---------------------------------------------------------------------------
# Stuck-target circuit breaker.
#
# $BUILDABLE's order is deterministic (tree order, tied on unmet resource
# demands and evidence merit — src/product/planner.ts) and nothing in it
# reacts to a build that already failed to ship. A solution whose instrument
# is a genuine, PERMANENT negative — the repository proves the hypothesis
# false rather than an implementation missing — never becomes SPENT (that
# only clears when the instrument starts passing) and so stays first every
# firing, forever, starving every candidate behind it. Observed 2026-08-16:
# one target ("two-stage-question-stop-count", open PR #130 since 2026-08-12)
# absorbed the model call on every firing for days while ~196 other buildable
# candidates sat completely untouched.
#
# The fix tracks, per solution, how many firings in a row failed to ship it
# WITHOUT the solution's own node file changing in between. A change to that
# file (discovery re-instrumenting it, a human editing it) is the signal that
# a fresh attempt might reach a different answer, so it resets the count
# instead of compounding it. Two failed attempts on an unchanged node is
# enough to stop paying for a third identical answer; this firing then skips
# to the next candidate. A solution only reaches this file at all after a
# real build attempt failed to ship it, so a healthy queue never touches it.
# ---------------------------------------------------------------------------
# (The threshold, the table and its two helpers are defined above the
# spec-first picker, which keys its own attempts into the same table.)

TARGET=""
FALLBACK_STUCK_TARGET=""
SPENT_COUNT=0
SKIPPED_STUCK=0
while IFS= read -r sol; do
  [ -n "$sol" ] || continue
  PERMIT_OUT="$(node "$CLI" buildable "$sol" --vault . --repo "$OST_AGENT_DIR" 2>&1)"
  case "$PERMIT_OUT" in
    *"buildable: SPENT"*)
      SPENT_COUNT=$(( SPENT_COUNT + 1 ))
      echo "build-pass: \"$sol\" was already built — its instrument passes today. Recording the green." >&2
      # First quoted string in the refusal is the test title; the command it ran
      # travels in backticks, so it cannot be mistaken for one.
      SPENT_TEST="$(printf '%s\n' "$PERMIT_OUT" | grep -oE '"[^"]+"' | head -1 | tr -d '"')"
      if [ -n "$SPENT_TEST" ]; then
        node "$CLI" verify "$SPENT_TEST" --repo "$OST_AGENT_DIR" --vault . >/dev/null 2>&1 || true
        git -C "$VAULT_DIR" add -- "${SPENT_TEST}.md" >/dev/null 2>&1 || true
        if [ -n "$(git -C "$VAULT_DIR" diff --cached --name-only 2>/dev/null)" ]; then
          git -C "$VAULT_DIR" -c user.name="ost-build-loop" -c user.email="build@localhost" \
            commit -q -m "chore(instruments): \"${SPENT_TEST}\" was green before this firing" >/dev/null 2>&1 || true
        fi
      fi
      # Shipped, by definition no longer stuck.
      stuck_clear "$sol"
      ;;
    *)
      SOL_FP="$(git -C "$VAULT_DIR" log -1 --format=%H -- "${sol}.md" 2>/dev/null || echo none)"
      STUCK_ATTEMPTS=""
      STUCK_FP=""
      IFS=$'\t' read -r STUCK_ATTEMPTS STUCK_FP < <(stuck_lookup "$sol") || true
      case "$STUCK_ATTEMPTS" in ''|*[!0-9]*) STUCK_ATTEMPTS=0 ;; esac
      if [ "$STUCK_ATTEMPTS" -ge "$STUCK_THRESHOLD" ] && [ "$STUCK_FP" = "$SOL_FP" ]; then
        # Same node, already failed to ship this many times in a row — the
        # same reasoning would run again for the same answer. Move on.
        SKIPPED_STUCK=$(( SKIPPED_STUCK + 1 ))
        [ -n "$FALLBACK_STUCK_TARGET" ] || FALLBACK_STUCK_TARGET="$sol"
        continue
      fi
      TARGET="$sol"
      break
      ;;
  esac
done <"$BUILDABLE"

# Every candidate this firing saw was stuck (or there was only one, and it
# was). Retry the one this loop has waited longest on rather than going idle
# — a fallback, not a first choice: ${SKIPPED_STUCK} candidate(s) were passed
# over above in a normal firing, and this only fires when none of them
# cleared.
if [ -z "$TARGET" ] && [ -n "$FALLBACK_STUCK_TARGET" ]; then
  TARGET="$FALLBACK_STUCK_TARGET"
fi

# Every candidate was spent (or there were none): try spec-first before idling.
if [ -z "$TARGET" ] && [ -z "$SPEC_FIRST_SOL" ] && [ "$BUILD_COUNT" -gt 0 ]; then
  pick_spec_first
fi

if [ -z "$TARGET" ] && [ -n "$SPEC_FIRST_SOL" ]; then
  LINEAGE="$(node "$CLI" lineage "$SPEC_FIRST_SOL" --vault . 2>/dev/null || true)"

  # Branching moves the checkout, so it only happens on a clean one: nothing a
  # person or an earlier pass left behind is carried onto the spec branch.
  if [ -n "$(git -C "$OST_AGENT_DIR" status --porcelain 2>/dev/null)" ]; then
    report "Build loop did not write the missing spec for \"$SPEC_FIRST_TEST\": the repository at $OST_AGENT_DIR has uncommitted changes, and this step only branches from a clean main. No model call was spent. The spec is written on the first firing after that checkout is clean."
    exit 0
  fi

  # A spec-writing pass is a model call like any other, so it is charged to the
  # same window and held by the same reserve.
  RESERVE_OUT="$(node "$CLI" loop reserve --kind build --claim --vault . 2>&1)"
  RESERVE_EXIT=$?
  if [ "$RESERVE_EXIT" -ne 0 ]; then
    report "Build loop held this firing before writing the missing spec for \"$SPEC_FIRST_TEST\", so no model call was spent. ${RESERVE_OUT} Nothing is required of you; the test stays first in line for the next firing."
    exit 0
  fi

  SF_SLUG="$(printf '%s' "$SPEC_FIRST_TEST" | tr '[:upper:] ' '[:lower:]-' | tr -cd 'a-z0-9-' | cut -c1-50)"
  SPEC_FIRST_BRANCH="spec-first/${SF_SLUG:-test}-$(date -u +%Y%m%d%H%M%S)"
  if ! git -C "$OST_AGENT_DIR" checkout -q main 2>/dev/null \
    || ! git -C "$OST_AGENT_DIR" checkout -q -b "$SPEC_FIRST_BRANCH" 2>/dev/null; then
    report "Build loop did not write the missing spec for \"$SPEC_FIRST_TEST\": it could not make a branch off main in $OST_AGENT_DIR. No model call was spent. Running 'git -C $OST_AGENT_DIR checkout main' by hand shows the reason."
    exit 0
  fi
  SF_BASE="$(git -C "$OST_AGENT_DIR" rev-parse HEAD)"

  SPEC_MCP_CONFIG="$(mktemp "${TMPDIR:-/tmp}/ost-spec-mcp.XXXXXX")"
  SPEC_PROMPT_FILE="$(mktemp "${TMPDIR:-/tmp}/ost-spec-prompt.XXXXXX")"
  trap 'rm -f "$SPEC_MCP_CONFIG" "$SPEC_PROMPT_FILE"; rm -rf "$LOCK"' EXIT
  # No MCP server at all: the two nodes it needs are in the prompt, and a pass
  # whose only job is one file in the repo has no business near the tree.
  printf '%s\n' '{"mcpServers":{}}' >"$SPEC_MCP_CONFIG"
  SPEC_TOOLS="Bash,Read,Edit,Write,Glob,Grep"
  SPEC_DENIED="NotebookEdit,Skill,Task"
  SPEC_DENIED="${SPEC_DENIED}${TELEMETRY_DENY}"

  cat >"$SPEC_PROMPT_FILE" <<SPECPROMPT
You are the spec-first step of an OST build loop. One assumption test in the tree names a
spec file that nobody has written. Until it exists, the test cannot fail for a reason that
has anything to do with its question, so nothing can be built against it. Your whole job
is to write that one spec, so that the loop can watch it fail.

Code repository: $OST_AGENT_DIR (cwd is the vault, so cd to the repository first)
Branch: $SPEC_FIRST_BRANCH, made from main by the loop and already checked out. Stay on it.
The one file you may create: $SPEC_FIRST_PATH
The command that will judge it: npx vitest run $SPEC_FIRST_PATH

THE TEST (vault node "$SPEC_FIRST_TEST", read only):

$(cat "$VAULT_DIR/${SPEC_FIRST_TEST}.md" 2>/dev/null || printf '(the test node could not be read)')

THE SOLUTION IT TESTS (vault node "$SPEC_FIRST_SOL", read only):

$(cat "$VAULT_DIR/${SPEC_FIRST_SOL}.md" 2>/dev/null || printf '(the solution node could not be read)')

The rules, and the loop checks every one of them after you exit:

1. Write ONLY $SPEC_FIRST_PATH. Do not create, edit or delete any other file in the
   repository or the vault: no source, no fixtures, no config, no helpers. The loop diffs
   the branch when you exit and discards an attempt that touched anything else.
2. Turn the test's threshold into assertions. Assert the behaviour the solution promises,
   at the bar the test states, so that the spec fails today because that behaviour does not
   exist yet and passes once it does. Read the code it will exercise first, so the
   assertions name real modules, real commands and real outputs.
3. It must fail on an assertion, not on loading. Import only modules that already exist,
   and reach the missing behaviour through entry points that exist today (run the CLI,
   call an existing function, read what it writes) and assert on what comes back. A spec
   that cannot load or collects no test measures nothing, and the loop discards it.
4. It must fail today. Run 'npx vitest run $SPEC_FIRST_PATH' and confirm it exits non-zero
   with a failed assertion whose message says what is missing. A spec that passes today is
   refused: it cannot tell a builder when the work is done.
5. Keep it small and honest: the fewest cases that settle the threshold. Do not lower the
   bar so the spec is easy to pass later, and do not pin an implementation the solution
   does not require.
6. If the threshold cannot be put as an assertion against this repository at all, because
   it asks about people, money or the world outside the code, write nothing and say so in
   the report. That is a finding, not a failure.
7. Do not commit, push, open a pull request, or run 'ost-agent verify'. The loop commits
   the file and runs the instrument itself: an observation you could write is a permit you
   granted yourself.

FINALLY, write a report of at most 60 words to $REPORT, one plain-text paragraph with no
markdown: what the spec asserts and why it fails today, or why no honest spec could be
written. Use the Write tool for that file.
SPECPROMPT

  report "Build loop started writing the missing spec for \"$SPEC_FIRST_TEST\" but did not finish: the pass was interrupted before it could report. Check the log."

  claude -p "$(cat "$SPEC_PROMPT_FILE")" \
    --mcp-config "$SPEC_MCP_CONFIG" \
    --strict-mcp-config \
    --allowedTools "$SPEC_TOOLS" \
    --disallowedTools "$SPEC_DENIED" \
    --output-format text
  SF_EXIT=$?
  rm -f "$SPEC_MCP_CONFIG" "$SPEC_PROMPT_FILE"
  SPEC_FIRST_AUTHOR_REPORT="$(cat "$REPORT" 2>/dev/null)"

  # What changed is read off git, never off what the pass says it did.
  SF_FAIL=""
  if [ "$SF_EXIT" -ne 0 ]; then
    SF_FAIL="the spec-writing pass exited $SF_EXIT"
  elif [ "$(git -C "$OST_AGENT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)" != "$SPEC_FIRST_BRANCH" ]; then
    SF_FAIL="the spec-writing pass left the repository on another branch"
  else
    SF_TOUCHED="$( { git -C "$OST_AGENT_DIR" diff --name-only "$SF_BASE" HEAD 2>/dev/null
      git -C "$OST_AGENT_DIR" status --porcelain --untracked-files=all 2>/dev/null | cut -c4-; } | sort -u | grep -v '^$')"
    if [ -z "$SF_TOUCHED" ]; then
      SF_FAIL="no spec was written"
    elif [ "$SF_TOUCHED" != "$SPEC_FIRST_PATH" ]; then
      SF_FAIL="the pass changed more than $SPEC_FIRST_PATH ($(printf '%s' "$SF_TOUCHED" | tr '\n' ' '))"
    fi
  fi

  if [ -z "$SF_FAIL" ] && [ -n "$(git -C "$OST_AGENT_DIR" status --porcelain 2>/dev/null)" ]; then
    git -C "$OST_AGENT_DIR" add -- "$SPEC_FIRST_PATH" >/dev/null 2>&1 \
      && git -C "$OST_AGENT_DIR" commit -q \
        -m "test: write the failing spec for \"$SPEC_FIRST_TEST\"" \
        -m "Written by the build loop's spec-first step. The loop runs it before any code is written, and only a failed assertion is recorded as the red a build may start from." \
        >/dev/null 2>&1 \
      || SF_FAIL="the spec could not be committed"
  fi

  if [ -z "$SF_FAIL" ]; then
    SPEC_FIRST_COMMIT="$(git -C "$OST_AGENT_DIR" rev-parse HEAD)"
    # The observation that decides everything, made in the shell like every other.
    if SF_VERIFY="$(node "$CLI" verify "$SPEC_FIRST_TEST" --repo "$OST_AGENT_DIR" --vault . 2>&1)"; then
      case "$SF_VERIFY" in
        *"**red**"*) : ;;
        *) SF_FAIL="the spec measured nothing when the loop ran it: $(printf '%s\n' "$SF_VERIFY" | head -1)" ;;
      esac
    else
      SF_FAIL="the spec passes against the repository today, so it cannot tell a builder when the work is done"
    fi
    git -C "$VAULT_DIR" add -- "${SPEC_FIRST_TEST}.md" >/dev/null 2>&1 || true
    if [ -n "$(git -C "$VAULT_DIR" diff --cached --name-only 2>/dev/null)" ]; then
      git -C "$VAULT_DIR" -c user.name="ost-build-loop" -c user.email="build@localhost" \
        commit -q -m "chore(instruments): record the spec-first observation for ${SPEC_FIRST_TEST}" >/dev/null 2>&1 || true
    fi
  fi

  if [ -n "$SF_FAIL" ]; then
    SPEC_FIRST_COMMIT=""
    # Keep the attempt on its own branch for whoever wants to read it, and give
    # the checkout back on main. Nothing is deleted.
    if [ "$(git -C "$OST_AGENT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)" = "$SPEC_FIRST_BRANCH" ] \
      && [ -n "$(git -C "$OST_AGENT_DIR" status --porcelain 2>/dev/null)" ]; then
      git -C "$OST_AGENT_DIR" add -A >/dev/null 2>&1 \
        && git -C "$OST_AGENT_DIR" commit -q -m "chore: keep a spec-first attempt the build loop refused" >/dev/null 2>&1 || true
    fi
    git -C "$OST_AGENT_DIR" checkout -q main >/dev/null 2>&1 || true

    # Same circuit breaker as a build: counted against the test node as it is
    # NOW, after this firing's own observation, so a refusal that wrote a line
    # does not read as discovery having changed the test.
    SF_FP="$(git -C "$VAULT_DIR" log -1 --format=%H -- "${SPEC_FIRST_TEST}.md" 2>/dev/null || echo none)"
    SF_PREV_ATTEMPTS=""
    SF_PREV_FP=""
    IFS=$'\t' read -r SF_PREV_ATTEMPTS SF_PREV_FP < <(stuck_lookup "spec-first: $SPEC_FIRST_TEST") || true
    case "$SF_PREV_ATTEMPTS" in ''|*[!0-9]*) SF_PREV_ATTEMPTS=0 ;; esac
    if [ "$SF_PREV_FP" = "$SF_FP" ]; then SF_ATTEMPTS=$(( SF_PREV_ATTEMPTS + 1 )); else SF_ATTEMPTS=1; fi
    stuck_clear "spec-first: $SPEC_FIRST_TEST"
    printf '%s\t%s\t%s\n' "spec-first: $SPEC_FIRST_TEST" "$SF_ATTEMPTS" "$SF_FP" >>"$STUCK_FILE"

    if [ "$SF_ATTEMPTS" -eq "$STUCK_THRESHOLD" ]; then
      # Once, on crossing the threshold: a plain inbox note for discovery's next
      # ingest, written by the shell exactly as the build breaker writes its own.
      INBOX_DIR="$VAULT_DIR/.ost-agent/inbox"
      mkdir -p "$INBOX_DIR"
      INBOX_FILE="$INBOX_DIR/$(date -u +%Y-%m-%d)-spec-first-stuck-$(printf '%s' "$SF_SLUG" | cut -c1-60).md"
      if [ ! -e "$INBOX_FILE" ]; then
        {
          printf '# Build note: no usable spec could be written for "%s" after %s attempt(s)\n\n' "$SPEC_FIRST_TEST" "$SF_ATTEMPTS"
          printf 'Source: build loop, automated, %s. Evidence class: observed (what git and the instrument showed, not what the model reported).\n\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
          printf 'The build loop tried to write the spec this test names (%s) and refused the result each time. Latest reason: %s.\n\n' "$SPEC_FIRST_PATH" "$SF_FAIL"
          printf 'Most recent report from the spec-writing pass:\n\n%s\n\n' "$SPEC_FIRST_AUTHOR_REPORT"
          printf 'For discovery or a human to decide: whether the threshold can be stated as an assertion against the repository, or whether this test belongs in the humans-required lane. The loop will not try again until this test node changes.\n'
        } >"$INBOX_FILE"
        git -C "$VAULT_DIR" add -- ".ost-agent/inbox/$(basename "$INBOX_FILE")" >/dev/null 2>&1 || true
        if [ -n "$(git -C "$VAULT_DIR" diff --cached --name-only 2>/dev/null)" ]; then
          git -C "$VAULT_DIR" -c user.name="ost-build-loop" -c user.email="build@localhost" \
            commit -q -m "chore(inbox): flag \"${SPEC_FIRST_TEST}\" after ${SF_ATTEMPTS} refused spec attempts" >/dev/null 2>&1 || true
        fi
      fi
    fi

    report "Build loop tried to write the missing spec for \"$SPEC_FIRST_TEST\" and kept none of it: ${SF_FAIL}. The attempt is left on branch $SPEC_FIRST_BRANCH for reading and main is untouched. Nothing is required of you; the test goes to the back of the queue and the next one is tried on the following firing. ${SPEC_FIRST_AUTHOR_REPORT}"
    prefix_lineage
    exit 0
  fi

  # The red is a real permit now. Confirm it the way every target is confirmed,
  # against the branch it was observed on, before a build is spent on it.
  printf '%s\t%s\t%s\t%s\t%s\n' "$SPEC_FIRST_SOL" "$SPEC_FIRST_TEST" "$SPEC_FIRST_PATH" "$SPEC_FIRST_BRANCH" "$SPEC_FIRST_COMMIT" >>"$SPEC_FIRST_FILE"
  stuck_clear "spec-first: $SPEC_FIRST_TEST"
  PERMIT_OUT="$(node "$CLI" buildable "$SPEC_FIRST_SOL" --vault . --repo "$OST_AGENT_DIR" 2>&1)"
  case "$PERMIT_OUT" in
    *"buildable: CLEARED"*) TARGET="$SPEC_FIRST_SOL" ;;
    *)
      report "Build loop wrote the missing spec for \"$SPEC_FIRST_TEST\" on branch $SPEC_FIRST_BRANCH and recorded it red, but the permit did not clear when it was re-checked: ${PERMIT_OUT} No build was attempted. Nothing is required of you; the branch is resumed when the permit clears."
      prefix_lineage
      exit 0
      ;;
  esac
fi

# A build that did not ship in the firing that wrote its spec resumes on the
# branch that holds the spec, instead of branching off a main that never saw it.
if [ -n "$TARGET" ] && [ -z "$SPEC_FIRST_COMMIT" ]; then
  SF_ENTRY="$(spec_first_lookup "$TARGET")"
  if [ -n "$SF_ENTRY" ]; then
    IFS=$'\t' read -r _sf_sol sf_test sf_path sf_branch sf_commit <<<"$SF_ENTRY"
    if ! git -C "$OST_AGENT_DIR" merge-base --is-ancestor "$sf_commit" "$sf_branch" 2>/dev/null; then
      # The branch is gone or no longer carries the spec: build as usual.
      spec_first_forget "$TARGET"
    elif [ "$(git -C "$OST_AGENT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)" = "$sf_branch" ] \
      || git -C "$OST_AGENT_DIR" checkout -q "$sf_branch" >/dev/null 2>&1; then
      SPEC_FIRST_TEST="$sf_test"
      SPEC_FIRST_PATH="$sf_path"
      SPEC_FIRST_BRANCH="$sf_branch"
      SPEC_FIRST_COMMIT="$sf_commit"
    else
      report "Build loop did not build \"$TARGET\": its spec is on branch $sf_branch and the loop could not check that branch out in $OST_AGENT_DIR, which usually means uncommitted changes are in the way. No model call was spent."
      exit 0
    fi
  fi
fi

if [ -z "$TARGET" ]; then
  report "Build loop ran and built nothing, because everything the tree offered had already been built. All ${BUILD_COUNT} candidate(s) carried a red observation that no longer holds — their instruments pass against the repository today — and ${SPENT_COUNT} stale permit(s) have now been closed with the green they were owed. No model call was spent. Nothing is required of you; the next test discovery writes reaches this loop on the following firing."
  exit 0
fi

# Computed once, here, because every report from this point on is about this one
# solution — including the two the script writes itself (the interrupted-firing
# placeholder and the claude-failed one), which are exactly the reports an
# operator reads without any other context about what the pass was doing.
#
# `|| true` and an empty result are a working state, not an error: an unreachable
# node has no lineage, `lineage` exits 1 saying so, and the report goes out
# unprefixed rather than headed by a bare arrow.
LINEAGE="$(node "$CLI" lineage "$TARGET" --vault . 2>/dev/null || true)"

# ---------------------------------------------------------------------------
# The discovery reserve — the one vault-side gate this loop is required to ask.
#
# Everything above is this loop's own business: its cadence, its lock, its state
# directory. The pool it is about to spend is not. Both wrappers launch Claude
# Code with the vault as cwd, so both write into `loop.spend.sessionsDir` and both
# are charged against the same window — and only the discovery pass ever asked
# (`loop due`). That is the mechanism behind "building crowds out the search for
# better evidence": nothing separated the two budgets, so the one with an artefact
# at the end took whatever it needed. This vault's own config records the
# consequence — the ceiling was raised eightfold on 2026-08-04 after discovery
# went 21 hours without firing.
#
# Asked HERE and not at the top of the script, deliberately. Most firings of this
# loop reach no model at all — they grep the tree, find nothing red, and exit — and
# charging those to the window would spend the budget on ticks that cost nothing.
# The claim is made at the last moment before the model call, so a pass on the
# ledger is a pass that really spent.
#
# A held reserve is a normal outcome, not a failure: exit 0, one report, no model
# call. `--claim` is what consumes the window; a check without it would read the
# same answer on every tick and refuse nothing, forever.
# ---------------------------------------------------------------------------
RESERVE_OUT="$(node "$CLI" loop reserve --kind build --claim --vault . 2>&1)"
RESERVE_EXIT=$?
if [ "$RESERVE_EXIT" -eq 22 ]; then
  report "Build loop held this firing: the shared window is down to the passes reserved for discovery, so no model call was spent. ${RESERVE_OUT} The target it would have built (\"$TARGET\") is still waiting and will be picked up on the first firing after the window rolls forward. Nothing is required of you — this is the reserve working, not a fault. Raise \`loop.reserve.totalPasses\` in ost.config.yaml if the split is wrong for how you actually work."
  exit 0
elif [ "$RESERVE_EXIT" -ne 0 ]; then
  # Any other non-zero is not a refusal — it is a vault this gate could not read,
  # which for a budget means the honest answer to "how much is left for discovery"
  # is not "all of it". Fail closed, the same way an unreadable transcript
  # directory refuses a firing rather than granting the whole ceiling
  # (`src/loop/spend.ts`). An undeclared reserve is NOT this branch: that comes
  # back exit 0 saying nothing is held, so a vault that never opted in keeps
  # building exactly as before.
  report "Build loop refused this firing: the discovery reserve could not be consulted, so this pass cannot tell whether the window it was about to spend belongs to discovery. ${RESERVE_OUT} No model call was spent and no build was attempted. The way out is the vault's config — running \`node ${CLI} loop reserve --kind build --vault .\` from ${VAULT_DIR} reproduces it. The target (\"$TARGET\") stays on the queue."
  exit 0
fi

MCP_CONFIG="$(mktemp "${TMPDIR:-/tmp}/ost-build-mcp.XXXXXX")"
trap 'rm -f "$MCP_CONFIG"; rm -rf "$LOCK"' EXIT

cat >"$MCP_CONFIG" <<JSON
{"mcpServers":{"ost-agent":{"command":"node","args":["$CLI","mcp","--vault","$VAULT_DIR"]}}}
JSON

# Read-only OST tools only. Every tool that writes the tree is absent from this grant AND
# named in the denial below, because deny beats allow in Claude Code and the two lists
# disagreeing is how a surface silently widens. A builder that can call ost_append_to_node
# can rewrite the requirement it is being measured against.
OST_READ_TOOLS="mcp__ost-agent__ost_read_tree,mcp__ost-agent__ost_next_work,mcp__ost-agent__ost_status,mcp__ost-agent__ost_debt,mcp__ost-agent__ost_check,mcp__ost-agent__ost_gate"
BUILD_TOOLS="Bash,Read,Edit,Write,Glob,Grep"
ALLOWED="$OST_READ_TOOLS,$BUILD_TOOLS"

# Task is denied on purpose and not as boilerplate. A delegated agent arrives with its own
# tool surface, which this allowlist does not constrain — and the observed failure was a
# review subagent merging the pull request containing the hole it had been asked to review.
DENIED="mcp__ost-agent__ost_add_evidence,mcp__ost-agent__ost_annotate,mcp__ost-agent__ost_append_to_node,mcp__ost-agent__ost_create_node,mcp__ost-agent__ost_detach_nodes,mcp__ost-agent__ost_edit_node,mcp__ost-agent__ost_flag_humans_required,mcp__ost-agent__ost_ingest_inbox,mcp__ost-agent__ost_judge_test,mcp__ost-agent__ost_link_nodes,mcp__ost-agent__ost_merge_nodes,mcp__ost-agent__ost_rank_source,mcp__ost-agent__ost_read_repo,mcp__ost-agent__ost_read_web,mcp__ost-agent__ost_review_standing,mcp__ost-agent__ost_search_web,mcp__ost-agent__ost_set_evidence,mcp__ost-agent__ost_set_instrument,mcp__ost-agent__ost_set_status,mcp__ost-agent__ost_sharpen_test,NotebookEdit,Skill,Task"
# Telemetry roots, the trusted CLI copy and its snapshot: see the block after the lock.
DENIED="${DENIED}${TELEMETRY_DENY}"

# The prompt is written to a FILE and never through `BUILD_PROMPT="$(cat <<PROMPT …)"`,
# and the difference is not style. Inside command substitution, bash parses the heredoc
# body looking for quote pairs, so a single apostrophe in ordinary English — "a human's
# finding" — is an unterminated string that kills the whole script at parse time. That is
# not hypothetical: it happened here, and because a parse error takes the file before line
# one runs, the loop could not even write a report saying it had died. Every due firing
# exited 2 in silence while the last successful report sat on screen looking current.
#
# A plain redirect is not parsed that way, so prose can be prose.
PROMPT_FILE="$(mktemp "${TMPDIR:-/tmp}/ost-build-prompt.XXXXXX")"

# Where the builder works. A spec-first target already has its branch, and the
# spec on it is the definition of done: the builder is told so, and the shell
# checks it after the build rather than trusting that it listened.
BRANCH_STEP="Branch off main;
   never commit to main directly."
if [ -n "$SPEC_FIRST_COMMIT" ]; then
  BRANCH_STEP="Work on the branch already checked
   out, $SPEC_FIRST_BRANCH: do not branch again, and never commit to main directly. Its
   first commit is the spec this build is measured against, $SPEC_FIRST_PATH, written by the
   loop's spec-first step and observed red by the loop before you started. Do not edit, move
   or delete that file. The loop checks it is unchanged before it ships anything, and it
   will not ship a build whose spec moved."
fi

# The corrections this workspace has already been given, read before the prompt is
# composed so they reach the session ahead of its first tool call.
#
# `--state "$STATE"` rather than the vault's `.git/`: this loop keeps its state outside
# the vault on purpose (see OST_BUILD_STATE at the top), and a ledger written inside would
# wedge discovery's dirty-tree gate — the one failure this whole split exists to avoid.
# `--project "$PWD"` derives the transcript directory through the CLI's own slug rule
# instead of re-deriving it with sed here; cwd is the vault, and that is the directory
# Claude Code writes this loop's sessions into.
#
# Seven of this loop's sessions hit the identical `Blocked: sleep …` refusal across four
# days. Each was told what to use instead, and none of them could tell the next one. This
# is the line that carries it forward. Substituted into the heredoc, not `cat`-ed in,
# because the heredoc is already how everything else in this prompt is assembled — and
# it is expanded here where a failure is a missing section rather than a dead firing.
CORRECTIONS="$(node "$CLI" corrections --state "$STATE" --project "$PWD" 2>/dev/null \
  || printf '(the corrections ledger could not be read this firing)')"

# The three self-reflection questions the loop asks about its own brief, rendered
# by the CLI for THIS target so each is bound to the solution and the test that
# cleared it (src/loop/reflection.ts). Rendered here rather than typed into the
# heredoc, because a copy of the questions in the script would be the abstract
# form — "does it understand what to build?" — that a builder answers "yes" to by
# reflex. Whether they catch anything is a human's measurement against the trace;
# this only makes sure they are asked, and asked of a named node.
REFLECTION="$(node "$CLI" reflection "$TARGET" --vault . 2>/dev/null \
  || printf '(the reflection gauge could not be rendered this firing)')"

cat >"$PROMPT_FILE" <<PROMPT
$CORRECTIONS

---

You are the build half of an OST loop. The discovery half maintains the tree; you do not
touch it. Your job is to build ONE solution the tree has already cleared for building, in
the code repository, and to report what you found doing it.

YOU OWN THIS REPOSITORY. Nobody is waiting to unblock you and nobody will decide the thing
you find in the middle of the work. An owner is the person for whom "that wasn't my task"
is never an available answer, and three things follow:

  - A decision you can make is a decision you must make. A choice you had the evidence to
    settle does not go in the report as a question. If you catch yourself about to ask one,
    work out which experiment answers it and run that instead. The report is for what you
    could NOT resolve, and it says what you tried.
  - A blocker you did not cause is still yours. A red gate on main, a half-finished module,
    a test that fails only on CI — "pre-existing" and "not from my change" are the start of
    a diagnosis, never an exit from it. Read the instrument: compare its number against the
    number the criterion recorded, run it at the commit before yours, profile before you
    blame a machine. A wall-clock gate failed six CI runs and was called flaky for a week
    while the real answer was a 3x regression a five-minute profile named.
  - If the environment is the limit, say so as work rather than as an excuse. A missing
    tool, permission or measurement is a finding this loop exists to surface. You cannot
    write the tree, so put it in the report in the shape a node needs: what you could not
    do, what it cost, and what would have let you do it.

Vault (READ ONLY, for reference): $VAULT_DIR
Code repository (where you work): $OST_AGENT_DIR
Solution cleared by the gate: "$TARGET"

THE TREE AS IT STANDS (computed by \`ost-agent rollup\`, not written by anyone):

$(node "$CLI" rollup --vault . 2>/dev/null || printf '(the top-level view could not be computed this firing)')

That is the whole tree, one line per category, so you can see where the thing you are
about to build sits and how much of its neighbourhood is already standing. Every figure
is read off the nodes — an exit code something watched, a result a human recorded — so
none of it is anybody's opinion of the work, including yours.

Work in the code repository. cwd is the vault, so cd to the repo first.

1. Read the solution node "$TARGET" in the vault and the assumption test beneath it. It
   cleared one of two permits and you must find out which, because they license different
   work. Run 'node $CLI buildable "$TARGET" --vault $VAULT_DIR' and read what it says.
   - If a test carries a RECORDED RESULT, that is a human's finding about the world and is
     the reason this is worth building. Read what it actually says — it may narrow the
     build considerably or contradict the solution's original framing.
   - If a test carries a RED INSTRUMENT, that command is your definition of done. It fails
     against this repository today and must pass when you are finished. Do not edit the
     test to make it pass; make the behaviour it names real. If the instrument turns out to
     be testing the wrong thing, STOP and say so in your report — a spec bent to fit the
     code it was supposed to judge is the one outcome this loop cannot survive.
   A red instrument says the work is defined, never that it was worth doing. If that is the
   only permit this target holds, say so in your report.
2. Build it, following the repository's CLAUDE.md and CONTRIBUTING.md. $BRANCH_STEP
3. Run the gates before pushing: 'npx tsc --noEmit' must exit 0 and 'npx vitest run' must
   be green. If you changed anything under src/, run 'npm run bundle' and commit
   dist/ost-agent.mjs. If you changed src/knowledge/ruleset.ts, run 'npm run gen:skill'
   and commit the regenerated SKILL.md.
4. Push and open a PR describing the problem, what changed, and what you verified. Then
   STOP. Do not merge, and do not wait for GitHub Actions — do not run 'gh pr checks', do
   not poll, do not sleep. GitHub CI is NOT a gate for this loop and its state must not
   delay you: on 2026-08-06 four finished branches sat open for four hours because GitHub
   acquired no runner, and the tree records that same wait across fourteen pull requests.
   After you exit, the loop itself runs 'ost-agent ship' — the same gates as step 3, run
   by the shell, with the merge conditional on exit codes it watched rather than on
   anything you report. Leave the branch checked out with a clean working tree so it can.
5. A red gate stops the merge, not the work. Never loosen a gate to get past one — but do
   not report a red gate you have not diagnosed either. Find out what it is telling you
   first; if it is a real defect, fix it, and if it belongs to somebody else's change, fix
   it anyway or say precisely what it is in the report. "It was already failing" is a fact
   about history, not a finding about the code. Note that a red gate in step 3 is now the
   ONLY thing between your work and main, so leaving one for later means shipping it.

You may NOT write to the vault. You have no tool that can, and you should not try — if
the build teaches you something the tree should know, put it in your report and the
operator will decide whether it becomes a node.

Do NOT run 'ost-agent verify' yourself. The loop runs the instruments before and after
you, on purpose: an observation you can write at will is a build permit you granted
yourself. Your job is to make the red command pass by building the thing, not to record
what it did.

$REFLECTION

FINALLY, and this is required: write a report of at most 90 words to $REPORT, as one
plain-text paragraph with no markdown. Say what you built, whether it merged, and any
finding that came out of the build process — especially anything that contradicts what
the node claimed, anything the recorded result did not cover, or anything that made the
build harder than the node implied. Findings are the point of this loop; a report that
only says "built it" has wasted the pass.

Before you write it, check the report you are about to write against these two: "Built
the retry classifier and it merged. Finding: the assumption test's recorded result only
covered the desktop client — the mobile client hits the same code path with a different
error shape the test never exercised, so this may not generalize there yet." is a report
worth having, because a reader learns something the node did not already say. "Built the
feature described in the solution node. Tests pass and the PR merged successfully." is
not, even though every word of it may be true — it tells the reader nothing they could
not have guessed from the loop having reached this step at all. If your draft reads like
the second one, you have not looked hard enough at what the build actually taught you;
go back and name it. Use the Write tool for that file.
PROMPT

trap 'rm -f "$MCP_CONFIG" "$PROMPT_FILE"; rm -rf "$LOCK"' EXIT

report "Build loop started on \"$TARGET\" but did not finish — the pass was interrupted before it could report. Check the log."

claude -p "$(cat "$PROMPT_FILE")" \
  --mcp-config "$MCP_CONFIG" \
  --strict-mcp-config \
  --allowedTools "$ALLOWED" \
  --disallowedTools "$DENIED" \
  --output-format text
CLAUDE_EXIT=$?

if [ "$CLAUDE_EXIT" -ne 0 ]; then
  report "Build loop failed while building \"$TARGET\": claude exited $CLAUDE_EXIT. Nothing was merged. The tree was not modified. Check the log for what it got through before it died."
  exit "$CLAUDE_EXIT"
fi

# ---------------------------------------------------------------------------
# Postflight: did the instrument actually go green?
#
# The model reports what it believes it did. This records what the command
# actually does now, which is the only half of the claim that is checkable — and
# it closes the loop the red observation opened: red, build, green, all three
# observed by something with no stake in the answer.
#
# A build the model called finished whose instrument is still red is the most
# useful thing this loop can find, so it is reported rather than smoothed over.
# ---------------------------------------------------------------------------
# The spec guard, for a spec-first target. It runs BEFORE the postflight
# observation on purpose: a build that edited its own spec into passing would
# otherwise be recorded green, which is the one outcome test-first exists to
# make impossible. Checked against the commit and against the working tree.
SPEC_GUARD=""
if [ -n "$SPEC_FIRST_COMMIT" ]; then
  if ! git -C "$OST_AGENT_DIR" merge-base --is-ancestor "$SPEC_FIRST_COMMIT" HEAD 2>/dev/null; then
    SPEC_GUARD="the branch left checked out does not contain the spec commit, so this build was not measured against the spec the loop observed red"
  elif ! git -C "$OST_AGENT_DIR" diff --quiet "$SPEC_FIRST_COMMIT" HEAD -- "$SPEC_FIRST_PATH" 2>/dev/null \
    || ! git -C "$OST_AGENT_DIR" diff --quiet "$SPEC_FIRST_COMMIT" -- "$SPEC_FIRST_PATH" 2>/dev/null; then
    SPEC_GUARD="the build changed $SPEC_FIRST_PATH, the spec it was being measured against"
  fi
fi

TARGET_TEST=""
[ -n "$SPEC_GUARD" ] \
  || TARGET_TEST="$(node "$CLI" buildable "$TARGET" --vault . 2>/dev/null | grep -oE '"[^"]+" is red' | head -1 | sed 's/" is red//; s/^"//')"
if [ -n "$TARGET_TEST" ]; then
  if VERIFY_OUT="$(node "$CLI" verify "$TARGET_TEST" --repo "$OST_AGENT_DIR" --vault . 2>&1)"; then
    case "$VERIFY_OUT" in
      *"**green**"*) BUILD_OBSERVED="green" ;;
      *) BUILD_OBSERVED="still red" ;;
    esac
  else
    BUILD_OBSERVED="unverifiable"
  fi
  # Same discipline as the preflight: name the one file, never sweep the vault.
  git -C "$VAULT_DIR" add -- "${TARGET_TEST}.md" >/dev/null 2>&1 || true
  if [ -n "$(git -C "$VAULT_DIR" diff --cached --name-only 2>/dev/null)" ]; then
    git -C "$VAULT_DIR" -c user.name="ost-build-loop" -c user.email="build@localhost" \
      commit -q -m "chore(instruments): record the post-build observation for ${TARGET_TEST}" >/dev/null 2>&1 || true
  fi
  if [ "$BUILD_OBSERVED" != "green" ]; then
    echo "build-pass: WARNING — after the build, \"$TARGET_TEST\" is ${BUILD_OBSERVED}." >&2
    # Appended rather than replacing: the model's own report is evidence too, and
    # a disagreement between what it said and what the command does is the finding.
    printf '%s\n' "$(cat "$REPORT" 2>/dev/null) [Loop check: the instrument for this solution is ${BUILD_OBSERVED} after the build, so the definition of done was not met regardless of what the report above says.]" >"$REPORT"
  fi
fi

# ---------------------------------------------------------------------------
# Ship: run the gates here and merge on what they said.
#
# This is the step that used to be `gh pr checks --watch` inside the model's own
# turn, and moving it out here is the whole point. Two things changed:
#
#   - The gate is LOCAL. Nothing waits on GitHub Actions, which on 2026-08-06
#     acquired no runner for four hours and left four finished branches open.
#     The committed workflow still runs on main and on pull requests; it is a
#     signal now rather than a gate, and no merge waits on it.
#   - The gate is not the MODEL's. A builder told "run the gates, then merge" is
#     a builder asserting its own health, which is the exact shape
#     src/loop/exitLaundering.ts exists to refuse. `ost-agent ship` re-runs tsc,
#     the suite and the drift checks itself, as argv with no shell to launder an
#     exit code through, and merges only on what it watched.
#
# Exit 20 means the branch was never eligible (dirty tree, nothing to merge, the
# model left main checked out). Exit 1 means a gate went red — that is a finding
# about the code, and it is appended to the report rather than smoothed over.
# ---------------------------------------------------------------------------
# The ship runs from the copy taken before the worker started, never from the
# bundle the worker's branch left on disk, and not at all if telemetry the worker
# was denied came back rewritten. See the block after the overlap lock.
TELEMETRY_GUARD="$(telemetry_guard)"
if [ -n "$SPEC_GUARD" ]; then
  SHIP_OUT="not shipped: $SPEC_GUARD"
  SHIP_EXIT=20
elif [ -n "$TELEMETRY_GUARD" ]; then
  SHIP_OUT="not shipped: $TELEMETRY_GUARD"
  SHIP_EXIT=20
else
  SHIP_OUT="$(node "$TRUSTED_CLI" ship --repo "$OST_AGENT_DIR" 2>&1)"
  SHIP_EXIT=$?
fi
printf '%s\n' "$SHIP_OUT"
case "$SHIP_EXIT" in
  0) SHIP_NOTE="$(printf '%s' "$SHIP_OUT" | grep -E '^shipped ' | head -1)" ;;
  20) SHIP_NOTE="NOT MERGED — the branch was not eligible to ship: $(printf '%s' "$SHIP_OUT" | grep -E '^not shipped' | head -1)" ;;
  *) SHIP_NOTE="NOT MERGED — a gate went red when the loop re-ran it: $(printf '%s' "$SHIP_OUT" | grep -E '^not shipped' | head -1)" ;;
esac
# Appended, never substituted: the model's report is evidence, and a disagreement
# between "I verified the gates" and what the gates just did is the finding.
printf '%s\n' "$(cat "$REPORT" 2>/dev/null) [Loop ship: ${SHIP_NOTE}]" >"$REPORT"
telemetry_guard >/dev/null
if [ -n "$TELEMETRY_NOTE" ]; then
  printf '%s\n' "$(cat "$REPORT" 2>/dev/null) [Telemetry: ${TELEMETRY_NOTE}]" >"$REPORT"
fi
if [ -n "$SPEC_FIRST_AUTHOR_REPORT" ]; then
  printf '%s\n' "$(cat "$REPORT" 2>/dev/null) [Spec first: the loop wrote $SPEC_FIRST_PATH and observed it red before this build. ${SPEC_FIRST_AUTHOR_REPORT}]" >"$REPORT"
fi

# ---------------------------------------------------------------------------
# Stuck-target bookkeeping — continues the circuit breaker set up before the
# claude invocation above. SHIP_EXIT 0 means TARGET shipped: no longer stuck
# by definition, clear any record. Any other exit increments its count IF the
# node's own file is unchanged since the last attempt; a changed file resets
# to 1, because something about the solution moved and deserves a full-
# priority attempt rather than inheriting a stale count.
# ---------------------------------------------------------------------------
if [ "$SHIP_EXIT" -eq 0 ]; then
  stuck_clear "$TARGET"
  spec_first_forget "$TARGET"
else
  TARGET_FP="$(git -C "$VAULT_DIR" log -1 --format=%H -- "${TARGET}.md" 2>/dev/null || echo none)"
  PREV_ATTEMPTS=""
  PREV_FP=""
  IFS=$'\t' read -r PREV_ATTEMPTS PREV_FP < <(stuck_lookup "$TARGET") || true
  case "$PREV_ATTEMPTS" in ''|*[!0-9]*) PREV_ATTEMPTS=0 ;; esac
  if [ "$PREV_FP" = "$TARGET_FP" ]; then
    NEW_ATTEMPTS=$(( PREV_ATTEMPTS + 1 ))
  else
    NEW_ATTEMPTS=1
  fi
  stuck_clear "$TARGET"
  printf '%s\t%s\t%s\n' "$TARGET" "$NEW_ATTEMPTS" "$TARGET_FP" >>"$STUCK_FILE"

  if [ "$NEW_ATTEMPTS" -eq "$STUCK_THRESHOLD" ]; then
    # Crossing the threshold, exactly once — not on every subsequent skip —
    # leave a plain note in the vault's inbox for discovery's next
    # `ost_ingest_inbox` to fold in. This is a raw filesystem write done by
    # the deterministic wrapper, the same channel that already commits
    # instrument observations into the vault above — never an ost_* tree
    # write, and never the model's: the build agent has no path to this file
    # and never sees it. It states what was observed, not a verdict.
    INBOX_DIR="$VAULT_DIR/.ost-agent/inbox"
    mkdir -p "$INBOX_DIR"
    INBOX_SLUG="$(printf '%s' "$TARGET" | tr '[:upper:] ' '[:lower:]-' | tr -cd 'a-z0-9-' | cut -c1-60)"
    INBOX_FILE="$INBOX_DIR/$(date -u +%Y-%m-%d)-build-loop-stuck-${INBOX_SLUG}.md"
    if [ ! -e "$INBOX_FILE" ]; then
      {
        printf '# Build note — "%s" has not shipped after %s attempt(s) in a row\n\n' "$TARGET" "$NEW_ATTEMPTS"
        printf 'Source: build loop, automated, %s. Evidence class: observed — an exit code the loop watched, not what the model reported.\n\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        printf 'This solution cleared a build permit but has now failed to ship %s firing(s) in a row with its own node file unchanged in between, so each firing was reasoning about the same unresolved definition. The build loop cannot write the tree and is leaving this as evidence, not a verdict.\n\n' "$NEW_ATTEMPTS"
        printf 'Most recent build report:\n\n%s\n\n' "$(cat "$REPORT" 2>/dev/null)"
        printf 'For discovery or a human to decide: whether this is a diagnosed negative worth deferring, a solution worth reframing, or a gate worth revisiting. The build loop will keep passing over this target in favor of other buildable candidates until this node changes.\n'
      } >"$INBOX_FILE"
      git -C "$VAULT_DIR" add -- ".ost-agent/inbox/$(basename "$INBOX_FILE")" >/dev/null 2>&1 || true
      if [ -n "$(git -C "$VAULT_DIR" diff --cached --name-only 2>/dev/null)" ]; then
        git -C "$VAULT_DIR" -c user.name="ost-build-loop" -c user.email="build@localhost" \
          commit -q -m "chore(inbox): flag \"${TARGET}\" as stuck after ${NEW_ATTEMPTS} unshipped attempts" >/dev/null 2>&1 || true
      fi
    fi
  fi
fi

# Last, after every branch that could have rewritten the report — the model's own
# Write, and the postflight's disagreement note above.
prefix_lineage

# The vault must be clean when this exits. A build pass that dirties the vault wedges the
# discovery loop, whose `loop start` refuses a dirty tree — one loop silently killing the
# other is the failure this whole split was designed to avoid.
if [ -n "$(git -C "$VAULT_DIR" status --porcelain 2>/dev/null | grep -v '^.. \.ost-agent/usage/')" ]; then
  echo "build-pass: WARNING — the vault is dirty after a build pass. Discovery will refuse to fire until this is resolved." >&2
fi

exit 0
