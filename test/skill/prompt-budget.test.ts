/**
 * The instructions OST-Agent hands a model stay under the budgets in
 * `src/knowledge/prompt-budget.ts`.
 *
 * Why a build failure: the skill grew to 42.7 KB one reasonable rule at a time,
 * and nothing ever said no. A budget that only prints is a number nobody reads;
 * this one stops the merge and names the two ways out (move the rule into a
 * rules module, or show with the pruner that it is not needed).
 */
import { describe, expect, test } from "vitest";
import { measurePromptSurface, overBudget, type PromptPiece } from "../../scripts/prompt-inventory.js";
import { CORE_SKILL_BODY_CEILING_BYTES } from "../../src/knowledge/prompt-budget.js";

const pieces = measurePromptSurface();

describe("prompt budget", () => {
  test("every measured piece is under its budget", () => {
    expect(overBudget(pieces)).toEqual([]);
  });

  test("the measurement is real: the core skill, /ost-pass, the tool definitions and every rules module are in it", () => {
    const labels = pieces.map((p) => p.label);
    expect(labels).toContain("skill opportunity-solution-tree");
    expect(labels).toContain("command /ost-pass");
    expect(labels.some((l) => /^MCP tool definitions \(\d+ tools\)$/.test(l))).toBe(true);
    expect(labels.filter((l) => l.startsWith("rules module ")).length).toBeGreaterThanOrEqual(10);
    for (const p of pieces) expect(p.bytes, p.label).toBeGreaterThan(0);
  });

  test("only one skill ships, so the always-loaded descriptions cannot grow by adding skills unnoticed", () => {
    // Module skills were tried first and dropped: each costs a description in
    // every session, and the unattended pass disallows `Skill` anyway. Rules
    // modules are served by `ost_next_work` instead. A second skill is a
    // decision this test makes someone argue.
    expect(pieces.filter((p) => p.tier === "on-trigger" && p.label.startsWith("skill ")).map((p) => p.label)).toEqual(["skill opportunity-solution-tree"]);
  });

  test("a piece over its budget is reported, by name, with the way out", () => {
    const bloated: PromptPiece = { label: "skill opportunity-solution-tree", tier: "on-trigger", bytes: CORE_SKILL_BODY_CEILING_BYTES + 1, budget: CORE_SKILL_BODY_CEILING_BYTES };
    const [problem] = overBudget([bloated]);
    expect(problem).toMatch(/opportunity-solution-tree: \d+ bytes, budget 8192/);
    expect(problem).toMatch(/rules module|pruner/);
    expect(overBudget([{ ...bloated, bytes: CORE_SKILL_BODY_CEILING_BYTES }])).toEqual([]);
  });
});
