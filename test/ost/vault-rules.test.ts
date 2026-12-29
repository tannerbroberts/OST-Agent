/**
 * A vault states its own rules, so an agent with nothing but the folder can write
 * into it correctly (cold-agent trial, 2026-12-28: both agents read a vault
 * correctly and had to guess how to write into it; one self-promoted its result).
 *
 * The rules file is generated from the code's own lists, so these specs hold it
 * to those lists rather than to a copy of their contents.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { initVault } from "../../src/runner/init.js";
import { setOutcome } from "../../src/runner/set-outcome.js";
import { buildPassContext } from "../../src/runner/context.js";
import { regenerateStandingBriefing } from "../../src/ost/standing-briefing.js";
import { buildOstTools, CHILD_HIERARCHY } from "../../src/security/tools.js";
import { MCP_TOOL_NAMES } from "../../src/mcp/server.js";
import { Vault } from "../../src/ost/vault.js";
import { FRONTMATTER_FIELDS, NODE_STATUSES } from "../../src/ost/node.js";
import { RESERVED_HEADINGS, VERDICTS } from "../../src/ost/headings.js";
import { LANES } from "../../src/knowledge/lanes.js";
import { BELIEVABILITY_LADDER } from "../../src/knowledge/believability.js";
import { parseVerdictLine } from "../../src/ost/verdicts.js";
import { checkInvariants } from "../../src/eval/invariants.js";
import {
  AGENT_WRITE_TOOLS,
  GENERATED_MARK,
  RULES_POINTER_HEADING,
  VAULT_RULES_PARENTS,
  renderVaultRules,
  writeVaultRules,
} from "../../src/ost/vault-rules.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-vault-rules-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the rules file is the code's lists, rendered", () => {
  const text = renderVaultRules();

  test("the hierarchy it states is the one the write boundary enforces", () => {
    expect(VAULT_RULES_PARENTS).toEqual(CHILD_HIERARCHY);
  });

  test("it names every field, status, rung, lane, verdict word and reserved heading", () => {
    for (const f of FRONTMATTER_FIELDS) expect(text).toContain(`\`${f}\``);
    for (const s of NODE_STATUSES) expect(text).toContain(`\`${s}\``);
    for (const r of BELIEVABILITY_LADDER) expect(text).toContain(`\`${r.id}\``);
    for (const l of LANES) expect(text).toContain(`\`${l.id}\``);
    for (const v of VERDICTS) expect(text).toContain(v);
    for (const h of RESERVED_HEADINGS) expect(text).toContain(h);
  });

  test("its example verdict lines are lines the reader accepts", () => {
    const block = text.slice(text.indexOf("```\n## Results"), text.indexOf("```", text.indexOf("```\n## Results") + 3));
    const [person, agent] = block.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
    expect(parseVerdictLine(person, "person")).not.toBeNull();
    expect(parseVerdictLine(agent, "agent")).not.toBeNull();
  });

  test("every tool it lists exists, and the arguments it lists are exactly the ones the tool requires", () => {
    fs.writeFileSync(path.join(dir, "ost.config.yaml"), "outcome: x\n", "utf8");
    const tools = buildOstTools({ vault: new Vault(dir), dir, remote: { enabled: false }, surface: "test" }, MCP_TOOL_NAMES) as unknown as {
      name: string;
      input_schema: { required?: string[] };
    }[];
    for (const t of AGENT_WRITE_TOOLS) {
      const tool = tools.find((x) => x.name === t.tool);
      expect(tool, `${t.tool} is not on the MCP surface`).toBeDefined();
      expect([...t.args].sort(), t.tool).toEqual([...(tool!.input_schema.required ?? [])].sort());
      expect(text).toContain(`\`${t.tool}\``);
    }
  });

  test("it says where a new report goes, and what to do when the inbox or the briefing is out of reach", () => {
    expect(text).toMatch(/## Where a new report goes/);
    expect(text).toMatch(/most specific node whose claim it speaks/);
    expect(text).toMatch(/That report is\s+enough/);
    expect(text).toMatch(/until then it does not exist/);
  });

  test("it states the reconsideration path and who may promote", () => {
    expect(text).toMatch(/ost_add_evidence/);
    expect(text).toMatch(/verdictsToReconsider/);
    expect(text).toMatch(/ost-agent promote/);
    expect(text).toMatch(/never changes a node's `status`/);
  });
});

describe("a fresh vault explains itself", () => {
  test("init writes README at the root and points the Outcome at it, and check stays green", async () => {
    await initVault(dir, "Regulars come back more often", "Regulars");
    const readme = fs.readFileSync(path.join(dir, "README"), "utf8");
    expect(readme.startsWith(GENERATED_MARK)).toBe(true);
    const root = buildPassContext(dir).vault.read("Regulars");
    expect(root.body).toContain(RULES_POINTER_HEADING);
    expect(root.body).toContain("README file");
    expect(checkInvariants(buildPassContext(dir).vault.readTree())).toEqual([]);
  });

  test("set-outcome replaces the mandate and keeps the pointer out of it", async () => {
    await initVault(dir, "Regulars come back more often", "Regulars");
    await setOutcome(dir, "Regulars visit twice a week");
    const body = buildPassContext(dir).vault.read("Regulars").body;
    expect(body.startsWith("Regulars visit twice a week")).toBe(true);
    expect(body).toContain(RULES_POINTER_HEADING);
    expect(body).toContain("> Regulars come back more often");
    expect(body).not.toMatch(/> .*How this vault works/);
  });

  test("briefing rewrites a generated file, and never an operator's own README", async () => {
    await initVault(dir, "Regulars come back more often", "Regulars");
    const p = path.join(dir, "README");
    fs.writeFileSync(p, `${GENERATED_MARK}\nstale`, "utf8");
    regenerateStandingBriefing(dir, buildPassContext(dir).vault.readTree(), "2026-12-28");
    expect(fs.readFileSync(p, "utf8")).toBe(renderVaultRules());

    fs.writeFileSync(p, "# My café vault\n", "utf8");
    expect(writeVaultRules(dir)).toBeNull();
    expect(fs.readFileSync(p, "utf8")).toBe("# My café vault\n");
  });
});
