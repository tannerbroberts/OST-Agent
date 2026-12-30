/**
 * What a list-valued `source` must do beyond its spec (`multi-source-mapping.test.ts`):
 * be writable through the tool surface under the same refusals a single source gets,
 * survive the disk, and never read as stronger than its weakest citation anywhere.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Actor } from "../../src/adapters/source.js";
import { unearnedRung } from "../../src/eval/rungs.js";
import { subjectsFor } from "../../src/eval/faithfulness.js";
import { weakestProvenance } from "../../src/knowledge/believability.js";
import { appendObservation, resultObservations } from "../../src/knowledge/actor-trust.js";
import { computeNextWork } from "../../src/mcp/next-work.js";
import { readCitedSource } from "../../src/ost/cited-sources.js";
import { evidenceExtents } from "../../src/ost/extent.js";
import { deserialize, serialize, type OstNode } from "../../src/ost/node.js";
import { settleNodeCollision } from "../../src/ost/vault-merge.js";
import { Vault } from "../../src/ost/vault.js";
import { readEvidence, writeEvidence } from "../../src/processes/tree.js";
import { buildOstTools } from "../../src/security/tools.js";
import { validateToolInput, type ToolSchema } from "../../src/security/validateToolInput.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-cited-"));
  new Vault(dir).createNode(node({ title: "The mandate", layer: "Outcome", source: undefined }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function node(over: Partial<OstNode>): OstNode {
  return { title: "A need", layer: "Opportunity", tags: ["unvalidated"], links: [], body: "A need.", ...over };
}

function store(id: string, actor: Actor): void {
  writeEvidence(dir, { id, source: id, title: id, timestamp: "2026-08-10T00:00:00Z", body: `What ${id} said.` }, actor);
}

function createTool() {
  const tools = buildOstTools({ vault: new Vault(dir), dir, remote: { enabled: false } });
  return tools.find((t) => t.name === "ost_create_node") as unknown as {
    input_schema: ToolSchema;
    run: (i: unknown) => Promise<string>;
  };
}

const create = (source: unknown, evidence = "assertion") =>
  createTool().run({ title: "One need", layer: "Opportunity", parent: "The mandate", body: "A need.", source, evidence });

describe("the create tool", () => {
  test("a list passes the published schema and discharges every id it names", async () => {
    for (const id of ["INBOX:a.md", "INBOX:b.md", "INBOX:c.md"]) store(id, "inbox");
    const source = ["INBOX:a.md", "INBOX:b.md"];
    const schema = createTool().input_schema.properties!.source;
    expect(validateToolInput(schema, source)).toEqual([]);
    expect(validateToolInput(schema, "INBOX:a.md")).toEqual([]);
    expect(validateToolInput(schema, 3)).toEqual([expect.stringContaining("expected string or array")]);
    expect(validateToolInput(schema, ["INBOX:a.md", 3])).toHaveLength(1);

    await create(source);
    expect(computeNextWork(new Vault(dir), dir, 0).unmappedEvidence.map((e) => e.id)).toEqual(["INBOX:c.md"]);
  });

  test("one dangling id refuses the whole call and is named", async () => {
    store("INBOX:a.md", "inbox");
    await expect(create(["INBOX:a.md", "INBOX:typo.md"])).rejects.toThrow(/cites source "INBOX:typo\.md"/);
    expect(new Vault(dir).has("One need")).toBe(false);
  });

  test("a node cannot be born above its weakest citation", async () => {
    store("SLACK:g:1", "slack");
    store("INBOX:a.md", "inbox");
    for (const n of [1, 2, 3]) {
      appendObservation(dir, { kind: "channel", id: "slack", type: "corroboration", test: `T${n}`, verdict: "supported", by: "fixture" });
    }
    await expect(create(["SLACK:g:1", "INBOX:a.md"], "stated")).rejects.toThrow(/cannot declare 'stated'/);
    await expect(create(["SLACK:g:1"], "stated")).resolves.toMatch(/created/);
  });
});

describe("the disk shape", () => {
  test("a list round-trips, and one citation stays the plain string it always was", () => {
    const many = serialize(node({ source: ["INBOX:a.md", "INBOX:b.md"] }));
    expect(deserialize("A need", many).source).toEqual(["INBOX:a.md", "INBOX:b.md"]);
    expect(serialize(node({ source: ["INBOX:a.md"] }))).toBe(serialize(node({ source: "INBOX:a.md" })));
  });

  test("blanks, repeats and non-strings are not citations", () => {
    expect(readCitedSource(["a", " a ", "", 3, "b"])).toEqual(["a", "b"]);
    expect(readCitedSource([])).toBeUndefined();
  });
});

describe("the other readers", () => {
  test("WEB and INTERVIEW in a mixed list are ranked like anything else: weakest wins", () => {
    expect(weakestProvenance(["TRANSCRIPT:s", "INTERVIEW:ana"])).toBe("stated");
    expect(weakestProvenance(["TRANSCRIPT:s", "INTERVIEW:ana", "WEB:example.com"])).toBe("assertion");
    expect(weakestProvenance(undefined)).toBe("assertion");
  });

  test("'observed' needs every citation to be a recording", () => {
    const claim = (source: string[]) => unearnedRung(node({ evidence: "observed", source }), new Map());
    expect(claim(["TRANSCRIPT:a", "TRANSCRIPT:b"])).toBeNull();
    expect(claim(["TRANSCRIPT:a", "INBOX:b.md"])?.supported).toBe("assertion");
  });

  test("each dangling id is its own hygiene issue", () => {
    store("INBOX:a.md", "inbox");
    new Vault(dir).createNode(node({ source: ["INBOX:a.md", "INBOX:x.md", "INBOX:y.md"] }));
    const dangling = computeNextWork(new Vault(dir), dir, 0).hygieneIssues.filter((h) => h.issue.startsWith("unresolvable citation"));
    expect(dangling.map((h) => /source "([^"]+)"/.exec(h.issue)?.[1])).toEqual(["INBOX:x.md", "INBOX:y.md"]);
  });

  test("extents and faithfulness exhibits take in every cited record", () => {
    store("INBOX:a.md", "inbox");
    store("INBOX:b.md", "inbox");
    const n = node({ source: ["INBOX:a.md", "INBOX:b.md"] });
    expect([...evidenceExtents([n]).get("A need")!]).toEqual(["INBOX:a.md", "INBOX:b.md"]);
    expect(subjectsFor([n], readEvidence(dir))[0].exhibits.map((e) => e.id)).toEqual(["provenance", "INBOX:a.md", "INBOX:b.md"]);
  });

  test("a recorded result scores each distinct actor a node cites, once", () => {
    const t = node({ title: "T", layer: "AssumptionTest", source: ["SLACK:g:1", "SLACK:g:2", "INBOX:a.md"] });
    const actors = new Map<string, Actor>([["SLACK:g:1", "slack"], ["SLACK:g:2", "slack"], ["INBOX:a.md", "inbox"]]);
    const scored = resultObservations([t], actors, { test: "T", verdict: "refuted", by: "ana" });
    expect(scored.map((o) => o.id)).toEqual(["slack", "inbox"]);
  });

  test("a peer merge keeps every citation, whichever side runs it", () => {
    const ours = serialize(node({ source: ["INBOX:b.md", "INBOX:a.md"] }));
    const theirs = serialize(node({ source: "SLACK:g:1" }));
    for (const [x, y] of [[ours, theirs], [theirs, ours]]) {
      const settled = settleNodeCollision("A need", x, y, { at: "2026-08-10" });
      expect(settled.settleable && settled.resolved.source).toEqual(["INBOX:a.md", "INBOX:b.md", "SLACK:g:1"]);
    }
  });
});
