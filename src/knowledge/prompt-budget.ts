/**
 * How much of OST-Agent's own instructions a model is handed, and the ceiling on
 * each part.
 *
 * Why budgets and not a wish: every rule this repo learned was added to the
 * prompt and none was ever taken out, so by 2026-12-29 the skill a pass loaded
 * was 42.7 KB and `/ost-pass` another 19.3 KB — read in full whether the tree
 * had one bucket of work or eight. Tanner asked for modular skills "to avoid
 * prompt bloat". The split (src/knowledge/skill-modules.ts) took the core to
 * ~8 KB; these numbers are what keep it there, enforced by
 * `test/skill/prompt-budget.test.ts` over the measurements in
 * `scripts/prompt-inventory.ts`.
 *
 * Three tiers, by when the bytes reach the model:
 *
 * - **always** — in context for every session the plugin is installed in,
 *   whether or not anyone asks for discovery: the skill's and each command's
 *   `description` / `when_to_use`, and every MCP tool definition.
 * - **on-trigger** — loaded when the skill fires or a command runs: the core
 *   `SKILL.md` body and each command body.
 * - **on-demand** — a rules module, served by `ost_next_work` only when its
 *   bucket has work (or asked for by name).
 *
 * A budget that has to grow is a decision, not a fix: move a rule into a module,
 * or have the pruner show the prompt does as well without something, before
 * raising a number here — and say which in the commit.
 */

/** Skill and command `description` / `when_to_use` text, summed. */
export const ALWAYS_LOADED_DESCRIPTIONS_CEILING_BYTES = 3_000;

/**
 * Every MCP tool's name, description and input schema, summed. A ratchet, not a
 * target: it was 45.3 KB when this budget was set and is the largest
 * always-loaded cost the plugin has. It may shrink; it may not grow past this.
 */
export const MCP_TOOL_DEFINITIONS_CEILING_BYTES = 46_000;

/** The core `SKILL.md`, below its frontmatter. */
export const CORE_SKILL_BODY_CEILING_BYTES = 8_192;

/** Each slash command, below its frontmatter. */
export const COMMAND_BODY_CEILING_BYTES = 8_192;

/** Each rules module, as `ost_next_work` serves it. */
export const RULES_MODULE_CEILING_BYTES = 6_144;

/** Rough tokens for a byte count — four bytes a token for English prose. For reports, never for a gate. */
export const approxTokens = (bytes: number): number => Math.round(bytes / 4);
