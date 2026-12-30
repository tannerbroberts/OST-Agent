/**
 * The shipped instructions must not contradict the tools they drive.
 *
 * Eight discovery runs on unrelated goals (2026-12-29) all hit the same two
 * contradictions: `ost-assumptions.md` hung an AssumptionTest under the solution
 * (the tool requires an Assumption between them), and told the agent to append a
 * `[[wikilink]]` as the definition of done (`check` fails a second link). Each
 * agent spent reasoning reconciling them, and the tool corrected every one. This
 * pins the shipped text to the parent table the tools enforce.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { VAULT_RULES_PARENTS } from "../../src/ost/vault-rules.js";
import { activeModules, renderModule } from "../../src/knowledge/skill-modules.js";

const ROOT = path.resolve(__dirname, "../..");
const SHIPPED = [
  ...fs.readdirSync(path.join(ROOT, ".claude/commands")).filter((f) => f.endsWith(".md")).map((f) => `.claude/commands/${f}`),
  ".claude/skills/opportunity-solution-tree/SKILL.md",
];
const LAYERS = ["Outcome", "Opportunity", "Solution", "Assumption", "AssumptionTest", "Unknown"];
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** Every shipped text an agent reads: the command files, the core skill, and each module `ost_next_work` serves. */
const TEXTS: [string, string][] = [
  ...SHIPPED.map((rel): [string, string] => [rel, read(rel)]),
  ...activeModules().map((m): [string, string] => [`module ${m.name}`, renderModule(m)]),
];

describe("shipped rules agree with the tools", () => {
  it("reads the skill modules as well as the files", () => {
    expect(TEXTS.length).toBeGreaterThan(SHIPPED.length);
  });

  it("every 'an X under a Y' sentence names a parent the tools allow", () => {
    const bad: string[] = [];
    for (const [rel, text] of TEXTS) {
      for (const m of text.matchAll(/\ban? (\w+) (?:attaches )?under (?:an? |the )?(\w+)\b/g)) {
        const [child, parent] = [m[1]!, m[2]!];
        if (!LAYERS.includes(child) || !LAYERS.includes(parent)) continue;
        if (!(VAULT_RULES_PARENTS[child] ?? []).includes(parent)) bad.push(`${rel}: "${m[0]}"`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("no command creates an AssumptionTest with the solution as its parent", () => {
    for (const [rel, text] of TEXTS) {
      for (const line of text.split("\n")) {
        if (/layer `AssumptionTest`/.test(line)) expect(line, rel).not.toMatch(/layer `AssumptionTest`, parent = the solution/);
      }
    }
  });

  it("no command tells the agent to append a wikilink as a definition of done", () => {
    for (const [rel, text] of TEXTS) {
      for (const line of text.split("\n")) {
        if (!/ost_append_to_node/.test(line)) continue;
        expect(line, rel).not.toMatch(/the `\[\[wikilink\]\]` on its own line/);
      }
    }
  });

  it("no command asks the agent to pass a status or tag the tool stamps itself", () => {
    for (const [rel, text] of TEXTS) expect(text, rel).not.toMatch(/`status: unvalidated`, and an `unvalidated` tag/);
  });
});
