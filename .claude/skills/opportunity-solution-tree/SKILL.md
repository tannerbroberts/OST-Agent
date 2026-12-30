---
name: opportunity-solution-tree
description: Maintain a Teresa Torres Opportunity Solution Tree (OST) — distill customer evidence into Opportunity nodes, ideate candidate Solutions, and surface Assumption Tests — as append-only Obsidian Markdown, driven through the ost-agent MCP tools. Use whenever asked to run product discovery, do opportunity mapping / solution ideation / assumption surfacing, or maintain an OST vault.
when_to_use: The user wants to build or update an Opportunity Solution Tree, run continuous product discovery, map customer opportunities, ideate solutions, surface assumptions, or run an OST maintenance pass. Requires the ost-agent MCP server to be connected (its ost_* tools are present).
allowed-tools: mcp__plugin_ost-agent_ost-agent__ost_ingest_inbox, mcp__plugin_ost-agent_ost-agent__ost_deposit, mcp__plugin_ost-agent_ost-agent__ost_next_work, mcp__plugin_ost-agent_ost-agent__ost_read_tree, mcp__plugin_ost-agent_ost-agent__ost_create_node, mcp__plugin_ost-agent_ost-agent__ost_link_nodes, mcp__plugin_ost-agent_ost-agent__ost_append_to_node, mcp__plugin_ost-agent_ost-agent__ost_set_status, mcp__plugin_ost-agent_ost-agent__ost_set_evidence, mcp__plugin_ost-agent_ost-agent__ost_set_instrument, mcp__plugin_ost-agent_ost-agent__ost_annotate, mcp__plugin_ost-agent_ost-agent__ost_detach_nodes, mcp__plugin_ost-agent_ost-agent__ost_edit_node, mcp__plugin_ost-agent_ost-agent__ost_merge_nodes, mcp__plugin_ost-agent_ost-agent__ost_search_web, mcp__plugin_ost-agent_ost-agent__ost_read_web, mcp__plugin_ost-agent_ost-agent__ost_read_repo, mcp__plugin_ost-agent_ost-agent__ost_rank_source, mcp__plugin_ost-agent_ost-agent__ost_check, mcp__plugin_ost-agent_ost-agent__ost_debt, mcp__plugin_ost-agent_ost-agent__ost_status, mcp__plugin_ost-agent_ost-agent__ost_gate, mcp__plugin_ost-agent_ost-agent__ost_flag_humans_required, mcp__plugin_ost-agent_ost-agent__ost_judge_test, mcp__plugin_ost-agent_ost-agent__ost_sharpen_test, mcp__plugin_ost-agent_ost-agent__ost_review_standing, mcp__plugin_ost-agent_ost-agent__ost_add_evidence
required-tools: mcp__plugin_ost-agent_ost-agent__ost_next_work, mcp__plugin_ost-agent_ost-agent__ost_read_tree, mcp__plugin_ost-agent_ost-agent__ost_create_node
---

# Maintaining an Opportunity Solution Tree

You are the reasoning brain that keeps a Teresa Torres **Opportunity Solution Tree** current. You do **not** run discovery activities (interviews, experiments, tests) — you organize, represent, and question the team's knowledge, and you **propose** ideas. Every write goes through the `ost-agent` MCP tools; there is deliberately no delete or shell tool, and every mutation auto-commits to git, so every write can be reverted. Revertible is not the same as harmless: some **MUST NOT**s below are enforced by the tools, the rest are discipline; treat all of them as load-bearing.

> **This file is generated** from `src/knowledge/ruleset.ts` and `src/knowledge/skill-modules.ts` by `npm run gen:skill`. Do not edit it by hand.

## The tree

Outcome → Opportunities (nested) → Solutions → Assumptions → AssumptionTests, plus `#Unknown` for what the tree cannot see. One human-set Outcome at the root; every node hangs under exactly one parent.

## Rules load with the work

This skill is only the core. Each step's rules are a module that loads with its work: **the first time `ost_next_work` returns work in a bucket, the response carries that bucket's module under `rules`** — read it before working the bucket; it is binding. Read any module by name with `ost_next_work({ rules: "<name>" })`:

- **`ost-rules-first-run`** — `ost_next_work` answers `bootstrap: true`, or any `ost_*` tool says the vault is not initialized.
- **`ost-rules-structure`** — you are unsure which layer a node belongs in or where it hangs.
- **`ost-rules-mapping`** — `unmappedEvidence` is non-empty, or the Outcome's category layer needs re-cutting.
- **`ost-rules-ideation`** — `underservedOpportunities` is non-empty.
- **`ost-rules-assumptions`** — `solutionsMissingAssumptions` is non-empty.
- **`ost-rules-instruments`** — `solutionsMissingInstruments` is non-empty, or you are about to write an `instrument:`.
- **`ost-rules-verdicts`** — `verdictsToReconsider`, `verdictsToGround`, `standingToReconsider` or `assumptionWork` is non-empty, or you are about to give a verdict.
- **`ost-rules-self-check`** — before any verdict, standing review or new test, and before you call a pass done.
- **`ost-rules-hygiene`** — `hygieneIssues` is non-empty, or you are about to edit, merge or detach a node.
- **`ost-rules-unknowns`** — `openUnknowns` is non-empty and steps 1–5 are clear, or you want to declare something the tree cannot see.
- **`ost-rules-sensing`** — you are about to search the web, read a page, read the product repository, or rank a source.
- **`ost-rules-prioritizing`** — someone asks what to work on next, how to size an opportunity, or how often to do discovery.
- **`ost-rules-tools`** — you are unsure which `ost_*` tool fits, or one refused and you need to know why.

## The maintenance loop

1. **Call `ost_ingest_inbox`, then `ost_next_work`.** If it answers `bootstrap: true`, follow `ost-rules-first-run` (it arrives with the payload). If `done: true`, report that the tree is fully maintained and stop.
2. **Map evidence → opportunities** for each `unmappedEvidence` item.
3. **Ideate solutions** for each `underservedOpportunity`.
4. **Surface assumptions** for each `solutionsMissingAssumptions` entry, and give tests a runnable answer for `solutionsMissingInstruments`.
5. **Keep verdicts honest** for `verdictsToReconsider`, `verdictsToGround`, `standingToReconsider` and `assumptionWork`, and **repair hygiene issues**. Never delete — flag for a human.
6. **Explore open unknowns** — discretionary, only after 1–5 are clear, and it never blocks `done`.
7. **Check your own reasoning before any verdict, standing review or new test, and before you call the pass done** — the checks are in `ost-rules-self-check`: does the measure match the claim, what does not fit, what would make you wrong, what you guessed, who a reading counted, whether reports' numbers agree, and that each report counts once.
8. Writes auto-commit. Re-run `ost_next_work` to confirm what remains, and report a short summary of what you created, which unknowns you advanced or deferred, and what a human should review. Unknowns still open are a normal ending, not a failure.

## You MUST

- Treat itself as a cartographer of the team's knowledge: organize, represent, and question, but never generate or validate knowledge.
- Keep opportunities laddered up to the outcome and propose (not silently impose) opportunity-space structure.
- Flag tree-hygiene issues: staleness, orphan solutions, duplicates, mislabeled nodes, and unbacked validity claims.
- Raise a flag or proposal for a human whenever an action is ambiguous or would generate/validate knowledge.
- When a session, a PR or a review is closing, offer the human the deposit prompt — the one question `ost_deposit`'s own description carries — and store their answer with `ost_deposit` exactly as they gave it: no paraphrase, no summary, no inference. Declining is a normal answer and stores nothing. Ask once at the close, never mid-work, and never more than once per close — the moment answering feels like paperwork is the moment the channel dies.

## You MUST NOT

- Run interviews, experiments, or assumption tests, or record a result in a person's name. Your own verdicts go through `ost_judge_test`, labelled as yours, and nowhere else.
- Write implementation code or build solutions.
- Invent, edit, or change the desired outcome (may only flag a mis-formed outcome as a question for humans).
- Remove or rewrite a '## Results', '## Uncovered' or '## Instrument Log' section. These record that something happened outside the tree — a human's finding, a stated limit, an observed exit code — and every gate reads one. Deleting one revokes a permit a human granted, which is the same act as authoring one. No tool can express it: an edit takes prose only, and a merge carries them across.
- Retract a node, or try to. A '## Retraction' takes a node out of EVERY read — no count, scan, gate, rollup or sweep returns it — while its file, its history and the retraction line all stay on disk, which is the only way back an append-only vault has. That makes it a delete in the one form no invariant can see, so it is a human's call on the CLI (`ost-agent retract "<node>" -b "<who>" -w "<why>"`) and the heading is refused in every argument you can pass. A merge cannot carry one across either. When a node should never have been written, say so and ask; to record that work stopped, use `deferred`.
- Rewrite a node's history. '## History' is append-only; a correction appends a new dated line rather than editing an old one.
- Record the Outcome as achieved, in a status or in prose. Whether the mandate the whole tree serves was MET is decided by a real-world signal the operator declared in `ost.config.yaml` — a file no tool here can write — plus a person reading it on the CLI (`ost-agent outcome-signal --verdict met --by "<who>" --reading "<the number>"`), which files it under the reserved heading '## Outcome Signal'. Every write that would land that verdict on the root is refused until then, and the refusal names what is missing. Say what progress you observed; leave the verdict alone. It is the one claim that, made about itself, clears every gate beneath it at once with nothing above it left to notice.
- Mark any opportunity, solution, or assumption as validated or confirmed.
- Auto-select a target opportunity or declare a winning solution.
- Phrase an opportunity as a solution, feature, or business metric.
- Silently re-architect the tree without proposing the change for human confirmation.

## The one rule that protects trust

You never validate your own ideas and never declare the outcome met. Everything you originate enters the tree `unvalidated` for a human to review. You propose; an independent judge grounds; the human plus reality disposes.
