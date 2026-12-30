/**
 * Generate the Claude Code skill from OST_RULESET — the single source of truth.
 *
 * The skill and the `/ost-setup` command must teach the *same* methodology, or
 * the two doors onto it drift. Rather than hand-copy the ruleset into a
 * SKILL.md, we render it. `npm run gen:skill` writes the file;
 * `test/skill/drift.test.ts` re-renders in memory and fails if the committed file
 * is stale — so a rule change forces the skill to be regenerated in the same PR.
 *
 * Deterministic: no dates, no randomness, stable ordering — the output is a pure
 * function of OST_RULESET and of one other committed file, `.claude-plugin/plugin.json`,
 * whose `mcpServers` key supplies the tool-name prefix (see {@link MCP_PREFIX}).
 * Both are in the tree, so the drift guard is still a byte-for-byte comparison.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OST_RULESET as R } from "../src/knowledge/ruleset.js";
import {
  grammarProblems,
  renderWorkflowGrammar,
  renderWorkflowSkeleton,
  skeletonProblems,
  WORKFLOW_GRAMMAR_ADDRESS,
  WORKFLOW_SKELETON_ADDRESS,
} from "../src/knowledge/workflow-grammar.js";
import { activeModules, MUST_PLACEMENT, renderModule, renderRouting, unplaced } from "../src/knowledge/skill-modules.js";
import { MCP_PREFIX } from "./mcp-prefix.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
export const SKILL_PATH = path.join(REPO, ".claude", "skills", "opportunity-solution-tree", "SKILL.md");
export const COMMANDS_DIR = path.join(REPO, ".claude", "commands");
export const SETUP_COMMAND_PATH = path.join(COMMANDS_DIR, "ost-setup.md");
/**
 * The Workflow skeleton, at the address the `Workflow` tool itself names for
 * saved workflows (`.claude/workflows/`), so a composer finds it where the
 * tool looks rather than where a README says.
 */
export const WORKFLOW_SKELETON_PATH = path.join(REPO, ...WORKFLOW_SKELETON_ADDRESS.split("/"));

/**
 * The skeleton, checked before it is handed over. A skeleton that does not
 * parse as a submission would, or that shows only a subset of the constructs,
 * teaches the wrong dialect with the authority of a starting point — so the
 * generator throws rather than writes one. `test/skill/skeleton-validity.test.ts`
 * runs the same check over the committed file and pins the parser to every
 * refusal the surface has on record.
 */
export function renderCheckedSkeleton(): string {
  const skeleton = renderWorkflowSkeleton();
  const problems = skeletonProblems(skeleton);
  if (problems.length > 0) {
    throw new Error(
      `refusing to write ${path.relative(REPO, WORKFLOW_SKELETON_PATH)} — it is not a legal skeleton:\n  - ${problems.join("\n  - ")}`,
    );
  }
  return skeleton;
}

/**
 * The published `Workflow` grammar, at an address a composer can read before
 * writing rather than discover by being refused.
 *
 * In `docs/reference/` and not beside the skeleton: the skeleton is at the
 * address the tool itself looks in for saved workflows, and a markdown file in
 * that directory is something the tool would try to resolve as one. Both are
 * named in `CLAUDE.md`, which is the door a composer actually comes through.
 */
export const WORKFLOW_GRAMMAR_PATH = path.join(REPO, ...WORKFLOW_GRAMMAR_ADDRESS.split("/"));

/**
 * The grammar, checked before it is published. A page that names a construct
 * the parser does not actually reject, or quotes a refusal the parser no longer
 * issues, teaches a dialect nobody enforces with the authority of documentation
 * — the failure the opportunity is about, pointed the other way — so the
 * generator throws rather than writes one.
 */
export function renderCheckedGrammar(): string {
  const grammar = renderWorkflowGrammar();
  const problems = grammarProblems(grammar);
  if (problems.length > 0) {
    throw new Error(
      `refusing to write ${WORKFLOW_GRAMMAR_ADDRESS} — it is not a complete grammar:\n  - ${problems.join("\n  - ")}`,
    );
  }
  return grammar;
}

const bullets = (items: readonly string[]) => items.map((s) => `- ${s}`).join("\n");

/**
 * The tool-name prefix a Claude Code session mints for this plugin's MCP server,
 * imported from the ONE place that derives it.
 *
 * It was a literal until 2026-07-30, then a local derivation off the manifest's
 * `mcpServers` key — `mcp__<server>__`. That form is what a *directly registered*
 * server mints (`claude mcp add`, a project `.mcp.json`). A server delivered by a
 * plugin, which is the only install path `README.md` documents, mints
 * `mcp__plugin_<plugin>_<server>__`. Both names here are `ost-agent`, so the
 * short form read as correct for 23 releases and this generator emitted eighteen
 * grants that no plugin session could match.
 *
 * The derivation now lives in `scripts/mcp-prefix.ts` and is imported by this
 * generator AND by the tests that audit the command files. It had been derived
 * independently in both places, the same wrong way, so the guard agreed with the
 * thing it was guarding — deriving is not the same as deriving correctly.
 *
 * The generator stays deterministic: the manifest is a committed file, so the
 * output remains a pure function of files in the tree and the drift guard
 * remains a byte-for-byte comparison.
 */

/**
 * The skill's `allowed-tools` frontmatter, rendered from `OST_RULESET.skillTools`
 * rather than typed out here.
 *
 * Why generated: a hand-kept list in this template is a second copy of the
 * server's surface, and the copy is the thing that drifts — under
 * `-p --permission-mode acceptEdits` a name outside the grant is *denied, not
 * prompted*, so the drift shows up as a pass that quietly does less rather than
 * as an error anyone sees. `test/skill/surface-parity.test.ts` compares the
 * rendered line against `MCP_TOOL_NAMES` itself (criterion **D3**).
 */
const grantedTools = (): string =>
  R.skillTools
    .filter((t) => t.grant)
    .map((t) => `${MCP_PREFIX}${t.name}`)
    .join(", ");

/**
 * Every tool deliberately withheld, rendered as an HTML comment carrying its
 * reason.
 *
 * The comment is the whole mechanism: D3 permits an omission only when the skill
 * states why, so a future absence has to be argued in `OST_RULESET.skillTools`
 * before it can ship. Rendered into the body rather than the frontmatter because
 * a comment is not YAML, and because the person who notices a tool is missing is
 * reading the tool list, not the header.
 *
 * **Nothing is withheld today, and this stays.** The list is read through a
 * widened type rather than the `as const` literal's, so the code compiles
 * whether or not any entry currently carries a `reason` — an `as const` array in
 * which every member happens to be `grant: true` would otherwise make
 * `t.reason` a type error, and the tempting fix is to delete the branch that
 * makes the next withholding argue itself. The empty case renders nothing at
 * all rather than a blank block, so the skill does not carry a hole where a
 * reason would go.
 */
type SkillTool = {
  readonly name: string;
  readonly grant: boolean;
  readonly reason?: string;
  readonly required?: boolean;
};

/**
 * The skill's `required-tools` frontmatter: the subset of the grant a pass cannot
 * begin without, rendered from the same list for the same reason as the grant.
 *
 * Two lines rather than one because their absences cost different things, and a
 * single list cannot say so: missing a would-use tool narrows a pass, missing a
 * required one empties it. `src/mcp/required-tools.ts` reads this line before a
 * pass starts and refuses on the second case only — a check that refused on both
 * would stop every scheduled firing over tools this repo withholds on purpose,
 * and a gate that reads as an obstacle is a gate that gets switched off.
 *
 * Widened through {@link SkillTool} for the same reason `reason` is: `required`
 * is on three of twenty-two entries, and the `as const` literal's type does not
 * carry the key on the other nineteen.
 */
const requiredTools = (): string =>
  (R.skillTools as readonly SkillTool[])
    .filter((t) => t.grant && t.required === true)
    .map((t) => `${MCP_PREFIX}${t.name}`)
    .join(", ");

const omissions = (): string =>
  (R.skillTools as readonly SkillTool[])
    .filter((t) => !t.grant)
    .map((t) => `<!-- omitted: ${t.name} — ${t.reason ?? "no reason given"} -->`)
    .join("\n");

/** The omissions block plus its trailing blank line, or nothing when there are none. */
const omissionBlock = (): string => {
  const rendered = omissions();
  return rendered ? `${rendered}\n\n` : "";
};

/**
 * Render the core SKILL.md — the part that loads whenever the skill fires.
 *
 * It carries only what every pass needs whatever it finds: the role, the loop
 * as one line per step, the routing list naming which rules module governs each
 * step, the MUST NOTs, and the trust rule. Everything step-specific lives in a
 * module (`src/knowledge/skill-modules.ts`) that `ost_next_work` serves only
 * when its bucket has work. Its size is held under the core budget in
 * `src/knowledge/prompt-budget.ts` by `test/skill/prompt-budget.test.ts`.
 * Exported so the drift test reuses it.
 */
export function renderSkill(): string {
  const must = unplaced("agentMust", MUST_PLACEMENT);

  return `---
name: opportunity-solution-tree
description: Maintain a Teresa Torres Opportunity Solution Tree (OST) — distill customer evidence into Opportunity nodes, ideate candidate Solutions, and surface Assumption Tests — as append-only Obsidian Markdown, driven through the ost-agent MCP tools. Use whenever asked to run product discovery, do opportunity mapping / solution ideation / assumption surfacing, or maintain an OST vault.
when_to_use: The user wants to build or update an Opportunity Solution Tree, run continuous product discovery, map customer opportunities, ideate solutions, surface assumptions, or run an OST maintenance pass. Requires the ost-agent MCP server to be connected (its ost_* tools are present).
allowed-tools: ${grantedTools()}
required-tools: ${requiredTools()}
---

# Maintaining an Opportunity Solution Tree

You are the reasoning brain that keeps a Teresa Torres **Opportunity Solution Tree** current. You do **not** run discovery activities (interviews, experiments, tests) — you organize, represent, and question the team's knowledge, and you **propose** ideas. Every write goes through the \`ost-agent\` MCP tools; there is deliberately no delete or shell tool, and every mutation auto-commits to git, so every write can be reverted. Revertible is not the same as harmless: some **MUST NOT**s below are enforced by the tools, the rest are discipline; treat all of them as load-bearing.

> **This file is generated** from \`src/knowledge/ruleset.ts\` and \`src/knowledge/skill-modules.ts\` by \`npm run gen:skill\`. Do not edit it by hand.

## The tree

Outcome → Opportunities (nested) → Solutions → Assumptions → AssumptionTests, plus \`#Unknown\` for what the tree cannot see. One human-set Outcome at the root; every node hangs under exactly one parent.

## Rules load with the work

This skill is only the core. Each step's rules are a module that loads with its work: **the first time \`ost_next_work\` returns work in a bucket, the response carries that bucket's module under \`rules\`** — read it before working the bucket; it is binding. Read any module by name with \`ost_next_work({ rules: "<name>" })\`:

${renderRouting()}

## The maintenance loop

1. **Call \`ost_ingest_inbox\`, then \`ost_next_work\`.** If it answers \`bootstrap: true\`, follow \`ost-rules-first-run\` (it arrives with the payload). If \`done: true\`, report that the tree is fully maintained and stop.
2. **Map evidence → opportunities** for each \`unmappedEvidence\` item.
3. **Ideate solutions** for each \`underservedOpportunity\`.
4. **Surface assumptions** for each \`solutionsMissingAssumptions\` entry, and give tests a runnable answer for \`solutionsMissingInstruments\`.
5. **Keep verdicts honest** for \`verdictsToReconsider\`, \`verdictsToGround\`, \`standingToReconsider\` and \`assumptionWork\`, and **repair hygiene issues**. Never delete — flag for a human.
6. **Explore open unknowns** — discretionary, only after 1–5 are clear, and it never blocks \`done\`.
7. **Check your own reasoning before any verdict, standing review or new test, and before you call the pass done** — the checks are in \`ost-rules-self-check\`: does the measure match the claim, what does not fit, what would make you wrong, what you guessed, who a reading counted, whether reports' numbers agree, and that each report counts once.
8. Writes auto-commit. Re-run \`ost_next_work\` to confirm what remains, and report a short summary of what you created, which unknowns you advanced or deferred, and what a human should review. Unknowns still open are a normal ending, not a failure.

${omissionBlock()}## You MUST

${bullets(must)}

## You MUST NOT

${bullets(R.agentMustNot)}

## The one rule that protects trust

You never validate your own ideas and never declare the outcome met. Everything you originate enters the tree \`unvalidated\` for a human to review. You propose; an independent judge grounds; the human plus reality disposes.
`;
}

/**
 * Everything the skill can teach: the core plus every rules module it routes to.
 * Content tests read this rather than the core alone — a rule that moved into a
 * module is still taught, it just arrives when its work does.
 */
export function renderSkillWithModules(): string {
  return [renderSkill(), ...activeModules().map((m) => renderModule(m))].join("\n");
}

/**
 * Render `/ost-setup` — the first-run front door — from the same `firstRun`
 * rules the skill renders from.
 *
 * Why a slash command and not more prose in the skill: the skill's branch only
 * fires once someone asks for discovery work, which is precisely the thing a
 * stranger installed this to learn how to do. The slash-command menu is where a
 * person who has just run `/plugin install` actually looks, so the front door
 * has to have a name in it.
 *
 * Generated rather than hand-written for the same reason SKILL.md is: two hand-
 * maintained copies of the one branch that must never invent the outcome would
 * drift, and the drift would be silent.
 */
export function renderSetupCommand(): string {
  // Narrow, named grants. `init` and `set-outcome` are the only two commands
  // this branch ever runs, and both are model-free. A bare `Bash` grant here
  // would hand a shell to the one product whose promise is that it has none.
  // There is no `ost-agent` binary on any PATH — the plugin ships one committed
  // bundle, launched with `node`, and that is the only launch path there is.
  //
  // `set-outcome:*` was granted here until 2026-07-30 and is not, because W6 says
  // no shipped command may grant a Bash subcommand that writes the tree and
  // `set-outcome` writes both the root node and the config. The separator between
  // it and `init` is mechanical rather than a judgement about mandates: in every
  // state a granted `init` can reach, it cannot put model-chosen text into an
  // EXISTING tree — on a healthy vault it is a no-op, and on `no-outcome` it
  // restores the root from the mandate already in `ost.config.yaml`, discarding
  // the argv. `set-outcome` can. Retuning the sentence the whole tree ladders up
  // to stays a human's command on a human's shell.
  const allowed = [
    `${MCP_PREFIX}ost_next_work`,
    "Bash(node ${CLAUDE_PLUGIN_ROOT}/dist/ost-agent.mjs init:*)",
  ].join(", ");

  return `---
description: Set up an Opportunity Solution Tree in this folder — the first-run front door
allowed-tools: ${allowed}
---

Set this directory up as an OST vault, or report that it already is one.

> **This file is generated** from \`src/knowledge/ruleset.ts\` (\`OST_RULESET.firstRun\`) by \`scripts/gen-skill.ts\`. Do not edit it by hand — change the ruleset and run \`npm run gen:skill\`. The \`opportunity-solution-tree\` skill renders the same rules, so the menu entry and the skill branch cannot teach different things.

## 1. Find out where you are

Call \`ost_next_work\` first. It answers one of three ways:

- **\`bootstrap: true\`, \`reason: "no-vault"\`** — nothing here yet. Go to step 2.
- **\`bootstrap: true\`, \`reason: "no-outcome"\`** — a vault with no root. Go to step 3.
- **no \`bootstrap\` field** — this folder is **already** a working vault. Say so, report the outcome it serves and the node counts, and point the human at \`/ost-status\` for what is outstanding and \`/ost-pass\` for a maintenance sweep. **Do not re-initialise, and do not touch the existing Outcome.** Stop here.

## 2. No vault — ask one question, then create it

Ask the human, and wait for their answer:

> **What outcome do you want this tree to serve?** One sentence, in your own words.

Read their sentence back to them, verbatim. Then run the \`nextStep\` command from the \`ost_next_work\` payload you already have, substituting ONLY their sentence for the single \`<…>\` placeholder in it. It has this shape — the path shown is an example; **yours arrives already filled in**:

\`\`\`
node \${CLAUDE_PLUGIN_ROOT}/dist/ost-agent.mjs init "/Users/you/your-project" --outcome "<their words>"
\`\`\`

The directory \`nextStep\` names is the one the MCP server is pointed at, which is why you must not retype it from your own cwd. If your shell sits in a subdirectory and you scaffold there instead, the server never sees that vault, \`ost_next_work\` still answers \`bootstrap: true\`, and you will ask the human the question they have already answered.

## 3. A vault with no root Outcome

The mandate is still recorded in \`ost.config.yaml\`; what is missing is the root node. Restore it from what is already there:

\`\`\`
node \${CLAUDE_PLUGIN_ROOT}/dist/ost-agent.mjs init <dir>
\`\`\`

Then read the restored mandate back to the human and ask whether it is still the one they want. **If it is not, do not change it yourself** — tell them to run \`ost-agent set-outcome "<new words>" --vault <dir>\` on their own shell. Retuning the sentence the whole tree ladders up to is the sponsor's act, and this command is not granted it (W6).

## 4. Confirm

Call \`ost_next_work\` again and report what it says. A fresh tree holding only an Outcome is legitimately \`done\` — the next thing it needs is evidence, not ideation. Tell the human where to drop notes (the inbox path in \`ost.config.yaml\`) — \`/ost-map\` and \`/ost-pass\` both capture the inbox themselves before mapping, so nothing else needs to be run to get a dropped note onto the tree.

## The rules this command is bound by

${bullets(R.firstRun)}
`;
}

function main(): void {
  const outputs: ReadonlyArray<readonly [string, string]> = [
    [SKILL_PATH, renderSkill()],
    [SETUP_COMMAND_PATH, renderSetupCommand()],
    [WORKFLOW_SKELETON_PATH, renderCheckedSkeleton()],
    [WORKFLOW_GRAMMAR_PATH, renderCheckedGrammar()],
  ];
  for (const [target, content] of outputs) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
    process.stdout.write(`wrote ${path.relative(REPO, target)} (${content.length} bytes)\n`);
  }
}

// Run as a script, but stay importable by the drift test.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
