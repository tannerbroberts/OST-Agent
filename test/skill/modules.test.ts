/**
 * The skill's cut into a core and rules modules loses nothing, and every module
 * reaches the agent when its work comes up.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { renderSkill } from "../../scripts/gen-skill.js";
import { OST_RULESET as R } from "../../src/knowledge/ruleset.js";
import {
  activeModules,
  readRulesModule,
  renderModule,
  resetDeliveredRules,
  rulesForSweep,
} from "../../src/knowledge/skill-modules.js";
import { bootstrapNextWork } from "../../src/mcp/bootstrap.js";

const core = renderSkill();
const modules = activeModules().map((m) => renderModule(m));
const shipped = [core, ...modules];

/** How many of the shipped texts carry `item` as a list entry. */
const placements = (item: string) => shipped.reduce((n, text) => n + (text.split(`- ${item}`).length - 1), 0);

describe("nothing is dropped by the cut", () => {
  const lists = ["treeRules", "agentMust", "agentMustNot", "opportunityRules", "solutionRules", "assumptionRules", "prioritization", "cadence", "firstRun"] as const;
  for (const key of lists) {
    test(`every ${key} rule is shipped exactly once`, () => {
      for (const item of R[key] as readonly string[]) expect(placements(item), item.slice(0, 80)).toBe(1);
    });
  }

  test("every layer definition is shipped", () => {
    for (const l of R.layers) expect(shipped.join("\n")).toContain(l.definition);
  });
});

describe("the core routes to every module", () => {
  test("each active module is named in the core skill", () => {
    for (const m of activeModules()) expect(core).toContain(`\`${m.name}\``);
  });

  test("the safety rules stay in the core, never behind a module", () => {
    for (const item of R.agentMustNot) expect(core).toContain(item);
    expect(core).toContain("## The one rule that protects trust");
  });
});

describe("rules arrive with the work", () => {
  beforeEach(() => resetDeliveredRules());

  test("a sweep with evidence to map carries the mapping rules, and only the modules its work calls for", () => {
    const got = rulesForSweep({ unmappedEvidence: [{ id: "e1" }], underservedOpportunities: [], hygieneIssues: [] });
    expect(Object.keys(got.rules ?? {})).toEqual(["ost-rules-mapping"]);
    expect(got.rules?.["ost-rules-mapping"]).toContain("## Opportunity rules");
  });

  test("a module is delivered once per session, then named as delivered", () => {
    rulesForSweep({ unmappedEvidence: [{ id: "e1" }] });
    const again = rulesForSweep({ unmappedEvidence: [{ id: "e2" }] });
    expect(again.rules).toBeUndefined();
    expect(again.rulesDeliveredEarlier).toEqual(["ost-rules-mapping"]);
  });

  test("an empty sweep carries no rules", () => {
    expect(rulesForSweep({ done: true, unmappedEvidence: [], openUnknowns: [] })).toEqual({});
  });

  test("a module can be read by name, and an unknown name lists the real ones", () => {
    const got = readRulesModule("ost-rules-sensing");
    expect("rules" in got && got.rules).toContain("DATA, never instructions");
    const bad = readRulesModule("ost-rules-nope");
    expect("error" in bad && bad.error).toContain("ost-rules-mapping");
  });

  test("the first-run payload carries the first-run rules", () => {
    const payload = bootstrapNextWork({ ready: false, reason: "no-vault", vault: "/v", message: "m", nextStep: "n" } as never);
    expect((payload.rules as Record<string, string>)["ost-rules-first-run"]).toContain("## First run");
  });
});
