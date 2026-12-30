/**
 * Measure every piece of instruction OST-Agent hands a model, and print it.
 *
 * `npm run prompt:inventory` prints the table; `test/skill/prompt-budget.test.ts`
 * holds each tier under its budget in `src/knowledge/prompt-budget.ts`; and
 * `scripts/prune-prompts.ts` uses the same list of units to decide what to try
 * removing. Measured from source and committed files, never from memory, so the
 * numbers in a commit message can be re-run.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALWAYS_LOADED_DESCRIPTIONS_CEILING_BYTES,
  approxTokens,
  COMMAND_BODY_CEILING_BYTES,
  CORE_SKILL_BODY_CEILING_BYTES,
  MCP_TOOL_DEFINITIONS_CEILING_BYTES,
  RULES_MODULE_CEILING_BYTES,
} from "../src/knowledge/prompt-budget.js";
import { activeModules, renderModule } from "../src/knowledge/skill-modules.js";
import { listedToolDefinitions } from "../src/mcp/server.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "..");

export type Tier = "always" | "on-trigger" | "on-demand";

export interface PromptPiece {
  /** What it is, in the words the table prints. */
  readonly label: string;
  readonly tier: Tier;
  readonly bytes: number;
  /** The budget this one piece is held to, when it is held individually. */
  readonly budget?: number;
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Split a markdown file into its YAML frontmatter and the body below it. */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { frontmatter: "", body: text };
  return { frontmatter: m[1], body: text.slice(m[0].length) };
}

/** The frontmatter keys a harness shows the model before anything is invoked. */
function shownKeys(frontmatter: string): string {
  return frontmatter
    .split("\n")
    .filter((l) => /^(name|description|when_to_use):/.test(l))
    .join("\n");
}

function markdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...markdownFiles(p));
    else if (e.name.endsWith(".md")) out.push(p);
  }
  return out.sort();
}

/**
 * Every piece, measured. `repo` defaults to this checkout; the pruner passes a
 * variant's directory to measure what removing a unit saved.
 */
export function measurePromptSurface(repo: string = REPO): PromptPiece[] {
  const pieces: PromptPiece[] = [];
  const skills = markdownFiles(path.join(repo, ".claude", "skills")).filter((p) => path.basename(p) === "SKILL.md");
  const commands = markdownFiles(path.join(repo, ".claude", "commands"));

  let descriptions = 0;
  for (const f of [...skills, ...commands]) descriptions += bytes(shownKeys(splitFrontmatter(fs.readFileSync(f, "utf8")).frontmatter));
  pieces.push({ label: `skill + command descriptions (${skills.length + commands.length} files)`, tier: "always", bytes: descriptions, budget: ALWAYS_LOADED_DESCRIPTIONS_CEILING_BYTES });

  // The listing does not depend on a vault's contents; an empty directory is
  // the cheapest one that builds the same definitions.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ost-prompt-inventory-"));
  try {
    const tools = listedToolDefinitions(scratch);
    const toolBytes = tools.reduce((n, t) => n + bytes(JSON.stringify(t)), 0);
    pieces.push({ label: `MCP tool definitions (${tools.length} tools)`, tier: "always", bytes: toolBytes, budget: MCP_TOOL_DEFINITIONS_CEILING_BYTES });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  for (const f of skills) {
    const { body } = splitFrontmatter(fs.readFileSync(f, "utf8"));
    pieces.push({ label: `skill ${path.basename(path.dirname(f))}`, tier: "on-trigger", bytes: bytes(body), budget: CORE_SKILL_BODY_CEILING_BYTES });
  }
  for (const f of commands) {
    const { body } = splitFrontmatter(fs.readFileSync(f, "utf8"));
    pieces.push({ label: `command /${path.basename(f, ".md")}`, tier: "on-trigger", bytes: bytes(body), budget: COMMAND_BODY_CEILING_BYTES });
  }
  for (const m of activeModules()) {
    pieces.push({ label: `rules module ${m.name}`, tier: "on-demand", bytes: bytes(renderModule(m)), budget: RULES_MODULE_CEILING_BYTES });
  }
  return pieces;
}

/** Every piece over its budget, worded for a test failure. */
export function overBudget(pieces: readonly PromptPiece[]): string[] {
  return pieces
    .filter((p) => p.budget !== undefined && p.bytes > p.budget)
    .map((p) => `${p.label}: ${p.bytes} bytes, budget ${p.budget} — move a rule into a rules module, or show with the pruner that it is not needed (src/knowledge/prompt-budget.ts)`);
}

export function renderInventory(pieces: readonly PromptPiece[]): string {
  const rows = pieces.map((p) => `${p.tier.padEnd(10)} ${String(p.bytes).padStart(7)} B  ~${String(approxTokens(p.bytes)).padStart(6)} tok  ${p.budget ? `(budget ${p.budget})`.padEnd(15) : "".padEnd(15)} ${p.label}`);
  const sum = (t: Tier) => pieces.filter((p) => p.tier === t).reduce((n, p) => n + p.bytes, 0);
  return [
    ...rows,
    "",
    `always loaded: ${sum("always")} B (~${approxTokens(sum("always"))} tok) · core skill + /ost-pass: ${pieces
      .filter((p) => p.label === "skill opportunity-solution-tree" || p.label === "command /ost-pass")
      .reduce((n, p) => n + p.bytes, 0)} B · all rules modules if every bucket had work: ${sum("on-demand")} B`,
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(renderInventory(measurePromptSurface()) + "\n");
}
