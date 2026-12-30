/**
 * The instrument for "Cite three ids from one node and require all three to leave
 * the unmapped list."
 *
 * A node's frontmatter `source` may be a list. Three things must then hold: every
 * cited id is mapped, a plain-string `source` behaves as it always has, and a mixed
 * list is capped at its WEAKEST source. The last is a pre-commitment: taking the
 * strongest would let one good citation promote any number of weak ones.
 *
 * Nodes are written as files, because the frontmatter is the promised shape and
 * nothing here should pin how a node carries the list in memory. Everything is read
 * back through the two surfaces that matter: the sweep, and the evidence write gate.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Actor } from "../../src/adapters/source.js";
import { appendObservation } from "../../src/knowledge/actor-trust.js";
import { computeNextWork } from "../../src/mcp/next-work.js";
import { Vault } from "../../src/ost/vault.js";
import { writeEvidence } from "../../src/processes/tree.js";
import { buildOstTools } from "../../src/security/tools.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-multi-source-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function store(id: string, actor: Actor): void {
  writeEvidence(dir, { id, source: id, title: id, timestamp: "2026-08-10T00:00:00Z", body: `What ${id} said.` }, actor);
}

/** An Opportunity on disk whose `source` is exactly what is passed: a string or a YAML list. */
function writeNode(title: string, source: string | string[]): void {
  const yaml = Array.isArray(source) ? `\n${source.map((s) => `  - '${s}'`).join("\n")}` : ` '${source}'`;
  fs.writeFileSync(
    path.join(dir, `${title}.md`),
    `---\ntype: Opportunity\nsource:${yaml}\ncreated: '2026-08-10'\nevidence: assertion\n---\n` +
      `#Opportunity #unvalidated #evidence/assertion\n\nA need.\n`,
    "utf8",
  );
}

const unmapped = (): string[] =>
  computeNextWork(new Vault(dir), dir, 0)
    .unmappedEvidence.map((e) => e.id)
    .sort();

/** Ask the write gate for `stated`: the refusal it gave, or "allowed". */
async function declareStated(title: string): Promise<string> {
  const tools = buildOstTools({ vault: new Vault(dir), dir, remote: { enabled: false } });
  const gate = tools.find((t) => t.name === "ost_set_evidence") as unknown as { run: (i: unknown) => Promise<string> };
  try {
    await gate.run({ title, evidence: "stated" });
    return "allowed";
  } catch (e) {
    return (e as Error).message;
  }
}

/** Slack has earned `stated` on three supported tests; the inbox has earned nothing. */
function storeRankedEvidence(): void {
  for (const id of ["SLACK:general:1", "SLACK:general:2"]) store(id, "slack");
  for (const id of ["INBOX:a.md", "INBOX:b.md"]) store(id, "inbox");
  for (const n of [1, 2, 3]) {
    appendObservation(dir, {
      kind: "channel",
      id: "slack",
      type: "corroboration",
      test: `Supported claim ${n}`,
      verdict: "supported",
      by: "fixture",
    });
  }
}

test("a node citing three stored ids takes all three off the unmapped list", () => {
  const cited = ["TRANSCRIPT:one", "TRANSCRIPT:two", "TRANSCRIPT:three"];
  for (const id of [...cited, "TRANSCRIPT:uncited"]) store(id, "transcript");
  writeNode("One need seen in three sessions", cited);

  expect(unmapped(), "every id in a node's `source` list must count as mapped, and only those").toEqual([
    "TRANSCRIPT:uncited",
  ]);
});

test("a legacy node whose source is one string still maps that id, and is still ranked by it", async () => {
  storeRankedEvidence();
  writeNode("Heard in slack", "SLACK:general:1");
  writeNode("Dropped in the inbox", "INBOX:a.md");

  expect(unmapped()).toEqual(["INBOX:b.md", "SLACK:general:2"]);
  expect(await declareStated("Heard in slack")).toBe("allowed");
  expect(await declareStated("Dropped in the inbox")).toMatch(/cannot declare 'stated'/);
});

test("one `stated` source among two `assertion` sources is capped at `assertion`, wherever it sits", async () => {
  storeRankedEvidence();
  // Control: the gate is a ceiling and not a ban on lists.
  writeNode("All stated", ["SLACK:general:1", "SLACK:general:2"]);
  expect(await declareStated("All stated")).toBe("allowed");

  // First and last, so reading only one end of the list cannot pass for the weakest.
  writeNode("Stated first", ["SLACK:general:1", "INBOX:a.md", "INBOX:b.md"]);
  writeNode("Stated last", ["INBOX:a.md", "INBOX:b.md", "SLACK:general:1"]);
  for (const title of ["Stated first", "Stated last"]) {
    expect(await declareStated(title), `"${title}" must be held to its weakest source`).toMatch(
      /cannot declare 'stated'/,
    );
    expect(new Vault(dir).read(title).evidence).toBe("assertion");
  }
});
