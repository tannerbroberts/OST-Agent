import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  laneConflicts,
  proseDeclaredLane,
  proseLaneAmbiguity,
  runnableByCompute,
  setLane,
  suggestCaution,
  triageLanes,
} from "../../src/ost/lanes.js";
import { serialize, type OstNode } from "../../src/ost/node.js";
import { Vault } from "../../src/ost/vault.js";
import { askLedgerPath, latestAsk, readAskLedger } from "../../src/knowledge/asks.js";

const node = (title: string, layer: OstNode["layer"], links: string[] = [], extra: Partial<OstNode> = {}): OstNode => ({
  title,
  layer,
  tags: [],
  links,
  body: "b",
  evidence: "assertion",
  ...extra,
});

describe("triageLanes", () => {
  test("groups assumption tests by lane and keeps unlabelled ones visible", () => {
    const tree = [
      node("Out", "Outcome", ["Opp"]),
      node("Opp", "Opportunity", ["Sol"]),
      node("Sol", "Solution", ["A", "B", "C"]),
      node("A", "AssumptionTest", [], { lane: "compute-only" }),
      node("B", "AssumptionTest", [], { lane: "humans-required" }),
      node("C", "AssumptionTest"),
    ];

    const t = triageLanes(tree);

    expect(t.byLane["compute-only"]).toEqual(["A"]);
    expect(t.byLane["humans-required"]).toEqual(["B"]);
    expect(t.unlabelled).toEqual(["C"]);
    expect(t.totals).toEqual({ tests: 3, labelled: 2, unlabelled: 1 });
  });

  test("counts only assumption tests — a lane on any other layer is not triage", () => {
    const tree = [node("Out", "Outcome"), node("Sol", "Solution", [], { lane: "compute-only" })];

    expect(triageLanes(tree).totals.tests).toBe(0);
  });
});

describe("runnableByCompute — the safety boundary", () => {
  const tested = (title: string, extra: Partial<OstNode> = {}) =>
    node(title, "AssumptionTest", [], { body: "## Results\n- 2026-01-01 **supported** (ran by X) — done [reading: as recorded] [weighed: the run's notes]", ...extra });

  test("an UNLABELLED test is never runnable, however cheap it looks", () => {
    const tree = [node("A", "AssumptionTest")];

    expect(runnableByCompute(tree)).toEqual([]);
  });

  test("only compute-only tests are runnable", () => {
    const tree = [
      node("A", "AssumptionTest", [], { lane: "compute-only" }),
      node("B", "AssumptionTest", [], { lane: "one-command" }),
      node("C", "AssumptionTest", [], { lane: "pending-permission" }),
      node("D", "AssumptionTest", [], { lane: "humans-required" }),
    ];

    expect(runnableByCompute(tree).map((n) => n.title)).toEqual(["A"]);
  });

  test("a compute-only test that already recorded a result is done, not runnable", () => {
    const tree = [tested("A", { lane: "compute-only" }), node("B", "AssumptionTest", [], { lane: "compute-only" })];

    expect(runnableByCompute(tree).map((n) => n.title)).toEqual(["B"]);
  });

  test("the runnable backlog is reported by triage too", () => {
    const tree = [
      node("A", "AssumptionTest", [], { lane: "compute-only" }),
      tested("B", { lane: "compute-only" }),
      node("C", "AssumptionTest"),
    ];

    expect(triageLanes(tree).runnable).toEqual(["A"]);
  });
});

describe("suggestCaution — a mechanical triage aid that only ever errs toward people", () => {
  test("flags a test that names outside people, and cites the phrase that flagged it", () => {
    const s = suggestCaution(node("Two-week recruiting test for interview supply", "AssumptionTest"));

    expect(s?.lane).toBe("humans-required");
    expect(s?.why).toMatch(/interview|recruit/i);
  });

  test("reads the body as well as the title", () => {
    const s = suggestCaution(
      node("A cheap check", "AssumptionTest", [], { body: "Ask twenty strangers whether they would pay." }),
    );

    expect(s?.lane).toBe("humans-required");
    expect(s?.why).toMatch(/stranger/i);
  });

  test("says nothing when it sees no marker — silence is NOT a compute-only verdict", () => {
    // The one thing this function must never do is talk a pass into running a
    // test. It can only ever raise a hand; the permissive call stays human.
    expect(suggestCaution(node("Replay the fourteen existing journals", "AssumptionTest"))).toBeUndefined();
  });

  test("never suggests a lane compute is allowed to run", () => {
    const samples = [
      "Interview five real players",
      "Replay historical runs against a stall definition",
      "Pre-order probe — will anyone pay before the map proves itself",
      "Paper-classify the existing commit history",
      "",
    ];
    for (const title of samples) {
      const s = suggestCaution(node(title, "AssumptionTest"));
      if (s) expect(s.lane).toBe("humans-required");
    }
  });

  test("only speaks about assumption tests", () => {
    expect(suggestCaution(node("Interview five real players", "Solution"))).toBeUndefined();
  });
});

describe("setLane", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-lanes-"));
    fs.writeFileSync(path.join(dir, "ost.config.yaml"), "outcome: Test outcome\n", "utf8");
    fs.writeFileSync(path.join(dir, "A test.md"), serialize(node("A test", "AssumptionTest")), "utf8");
    fs.writeFileSync(path.join(dir, "A solution.md"), serialize(node("A solution", "Solution")), "utf8");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("writes the lane and records who classified it and why", () => {
    setLane(dir, { test: "A test", lane: "compute-only", by: "tanner", why: "replays journals already in the repo" });

    const after = new Vault(dir).read("A test");
    expect(after.lane).toBe("compute-only");
    expect(after.body).toMatch(/## History/);
    expect(after.body).toMatch(/lane: \(none\) → compute-only/);
    expect(after.body).toMatch(/by tanner/);
    expect(after.body).toMatch(/replays journals already in the repo/);
  });

  test("re-classifying keeps the earlier call in History — the record only grows", () => {
    setLane(dir, { test: "A test", lane: "compute-only", by: "tanner", why: "first read" });
    setLane(dir, { test: "A test", lane: "humans-required", by: "tanner", why: "on reflection it needs a person" });

    const after = new Vault(dir).read("A test");
    expect(after.lane).toBe("humans-required");
    expect(after.body).toMatch(/lane: \(none\) → compute-only/);
    expect(after.body).toMatch(/lane: compute-only → humans-required/);
  });

  test("refuses a lane classification with no reason — an unauditable label is worse than none", () => {
    expect(() => setLane(dir, { test: "A test", lane: "compute-only", by: "tanner", why: "  " })).toThrow(/why/i);
  });

  test("refuses an unattributed classification", () => {
    expect(() => setLane(dir, { test: "A test", lane: "compute-only", by: " ", why: "because" })).toThrow(/who/i);
  });

  test("refuses a lane that is not on the list", () => {
    expect(() =>
      setLane(dir, { test: "A test", lane: "cheap" as never, by: "tanner", why: "because" }),
    ).toThrow(/cheap/);
  });

  test("refuses to classify anything that is not an assumption test", () => {
    expect(() =>
      setLane(dir, { test: "A solution", lane: "compute-only", by: "tanner", why: "because" }),
    ).toThrow(/Solution/);
  });

  test("landing on pending-permission files an ask (P2)", () => {
    setLane(
      dir,
      { test: "A test", lane: "pending-permission", by: "tanner", why: "waiting on legal sign-off" },
      () => new Date("2026-01-01T00:00:00.000Z"),
    );
    const ledger = readAskLedger(dir);
    const ask = latestAsk(ledger, "A test");
    expect(ask).toMatchObject({ ts: "2026-01-01T00:00:00.000Z", test: "A test", by: "tanner", why: "waiting on legal sign-off" });
  });

  test("compute-only — the one lane that waits on nobody — files no ask", () => {
    setLane(dir, { test: "A test", lane: "compute-only", by: "tanner", why: "replays journals" });
    expect(fs.existsSync(askLedgerPath(dir))).toBe(false);
  });

  test("humans-required files an ask too — a mid-pass flag must survive the run that raised it", () => {
    setLane(
      dir,
      { test: "A test", lane: "humans-required", by: "run-one", why: "a person's reaction is the measurement" },
      () => new Date("2026-01-01T00:00:00.000Z"),
    );
    const ask = latestAsk(readAskLedger(dir), "A test");
    expect(ask).toMatchObject({ ts: "2026-01-01T00:00:00.000Z", test: "A test", by: "run-one" });
    // The filing carries the command that clears it, so the standing queue can
    // hand the operator an action rather than a title.
    expect(ask?.command).toContain('ost-agent result "A test"');
  });

  test("every needs-a-person classification appends an ask, keeping the earlier ones", () => {
    setLane(
      dir,
      { test: "A test", lane: "pending-permission", by: "tanner", why: "first ask" },
      () => new Date("2026-01-01T00:00:00.000Z"),
    );
    setLane(dir, { test: "A test", lane: "humans-required", by: "tanner", why: "reclassified" });
    setLane(
      dir,
      { test: "A test", lane: "pending-permission", by: "tanner", why: "re-asked" },
      () => new Date("2026-02-01T00:00:00.000Z"),
    );
    const ledger = readAskLedger(dir);
    expect(ledger.histories.get("A test")).toHaveLength(3);
    expect(latestAsk(ledger, "A test")?.why).toBe("re-asked");
  });
});

describe("the lane survives a round-trip through the file format", () => {
  test("serialize → deserialize keeps the lane", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-lane-rt-"));
    try {
      fs.writeFileSync(path.join(dir, "ost.config.yaml"), "outcome: o\n", "utf8");
      const withLane = node("T", "AssumptionTest", [], { lane: "one-command" });
      fs.writeFileSync(path.join(dir, "T.md"), serialize(withLane), "utf8");

      expect(new Vault(dir).read("T").lane).toBe("one-command");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a garbage lane in frontmatter is dropped rather than trusted", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-lane-bad-"));
    try {
      fs.writeFileSync(path.join(dir, "ost.config.yaml"), "outcome: o\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "T.md"),
        "---\ntype: AssumptionTest\nlane: whatever-i-like\n---\n#AssumptionTest\n\nbody\n",
        "utf8",
      );

      const read = new Vault(dir).read("T");
      expect(read.lane).toBeUndefined();
      expect(runnableByCompute([read])).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("proseDeclaredLane — the label the tool cannot read", () => {
  test("finds a lane a node declares in its prose but not in its frontmatter", () => {
    const t = node("A", "AssumptionTest", [], {
      body: "**Lane: compute-only.** A regex replayed over two local git histories.",
    });

    expect(proseDeclaredLane(t)).toEqual({
      lane: "compute-only",
      quote: "Lane: compute-only",
      sentence: "Lane: compute-only.",
    });
  });

  test("reads the declaration without the bold markers, and case-insensitively", () => {
    const plain = node("A", "AssumptionTest", [], { body: "lane: humans-required — needs five players." });

    expect(proseDeclaredLane(plain)?.lane).toBe("humans-required");
  });

  test("stays silent when the frontmatter already carries a lane — there is nothing to reconcile", () => {
    const t = node("A", "AssumptionTest", [], {
      lane: "compute-only",
      body: "**Lane: compute-only.**",
    });

    expect(proseDeclaredLane(t)).toBeUndefined();
  });

  test("reports the mismatch when prose and frontmatter disagree, quoting both", () => {
    const t = node("A", "AssumptionTest", [], {
      lane: "humans-required",
      body: "**Lane: compute-only.** ...",
    });

    // A human moved it to humans-required and left stale prose behind, or the
    // prose is right and the label is wrong. Either way a person decides.
    expect(proseDeclaredLane(t, { includeConflicts: true })).toEqual({
      lane: "compute-only",
      quote: "Lane: compute-only",
      sentence: "Lane: compute-only.",
      conflictsWith: "humans-required",
    });
  });

  test("ignores a lane word that is not a declaration", () => {
    const t = node("A", "AssumptionTest", [], {
      body: "The compute-only lane is the one an agent may run. This test is not in it.",
    });

    expect(proseDeclaredLane(t)).toBeUndefined();
  });

  test("ignores an unrecognised lane name — a label nobody defined is not a label", () => {
    const t = node("A", "AssumptionTest", [], { body: "**Lane: free-for-all.**" });

    expect(proseDeclaredLane(t)).toBeUndefined();
  });

  test("only reads assumption tests", () => {
    const sol = node("S", "Solution", [], { body: "**Lane: compute-only.**" });

    expect(proseDeclaredLane(sol)).toBeUndefined();
  });
});

describe("proseDeclaredLane reads a declaration, not any sentence containing the word", () => {
  // Both cases below were found in the live ost-agent-meta vault, not invented.
  // They are the reason the conflict half could not ship on top of the reader
  // as it stood: one of them the reader gets wrong today, and the other it
  // would start getting wrong the moment conflicts became visible.

  test("ignores the audit trail `lane: X → Y` that setLane itself writes under ## History", () => {
    // This is the trap. `Vault.setLane` appends `- <date> lane: <prev> → <next>`
    // to ## History. Reclassify a test and its own audit line reads, to a regex,
    // as prose declaring the OLD lane — so every reclassified node would report
    // a conflict against its own history. The tool would be arguing with itself.
    const t = node("A", "AssumptionTest", [], {
      lane: "humans-required",
      body: [
        "It needs five players in a room.",
        "",
        "## History",
        "- 2026-07-26 lane: compute-only → humans-required — by Tanner — it needs real people",
      ].join("\n"),
    });

    expect(proseDeclaredLane(t, { includeConflicts: true })).toBeUndefined();
  });

  test("ignores a lane named in an ## Issues annotation — commentary is not a declaration", () => {
    const t = node("A", "AssumptionTest", [], {
      body: ["Some test.", "", "## Issues", "- 2026-07-26 flagged: should this be lane: compute-only?"].join("\n"),
    });

    expect(proseDeclaredLane(t)).toBeUndefined();
  });

  test("still reads a declaration in the node's own prose above the sections", () => {
    const t = node("A", "AssumptionTest", [], {
      body: ["**Lane: compute-only.** A regex over git history.", "", "## History", "- 2026-07-26 created"].join("\n"),
    });

    expect(proseDeclaredLane(t)?.lane).toBe("compute-only");
  });
});

describe("a declaration that names two lanes is not a declaration", () => {
  // Live, in ost-agent-meta, on "Do named unfixed thresholds actually get fixed":
  //   **Lane: compute-only for the census, humans-required for the fixing.**
  // The reader took the first match and handed the operator a paste-ready
  // `--set compute-only` — i.e. it invited a human to classify the human half
  // of a split test into compute's reach, using the test's own words as the
  // justification. Reading half a sentence and reporting it as the whole is the
  // one failure this reader cannot be allowed to have.
  const split = () =>
    node("A", "AssumptionTest", [], {
      body: "**Lane: compute-only for the census, humans-required for the fixing.** Counting is mechanical.",
    });

  test("refuses to report a qualified declaration as a clean one", () => {
    expect(proseDeclaredLane(split())).toBeUndefined();
  });

  test("reports it as an ambiguity instead, naming every lane the sentence claims", () => {
    expect(proseLaneAmbiguity(split())).toEqual({
      quote: "Lane: compute-only for the census, humans-required for the fixing.",
      names: ["compute-only", "humans-required"],
    });
  });

  test("a clean declaration is not an ambiguity", () => {
    const t = node("A", "AssumptionTest", [], { body: "**Lane: compute-only.** A regex over git history." });

    expect(proseLaneAmbiguity(t)).toBeUndefined();
  });

  test("the ambiguity check is scoped to the declaring sentence, not the whole note", () => {
    // A later paragraph explaining why the OTHER lane does not apply is normal
    // prose and must not poison the declaration.
    const t = node("A", "AssumptionTest", [], {
      body: "**Lane: compute-only.** It is not humans-required: no person is part of the measurement.",
    });

    expect(proseDeclaredLane(t)?.lane).toBe("compute-only");
    expect(proseLaneAmbiguity(t)).toBeUndefined();
  });

  test("an ambiguous declaration never surfaces as a conflict either", () => {
    const t = node("A", "AssumptionTest", [], {
      lane: "humans-required",
      body: "**Lane: compute-only for the census, humans-required for the fixing.**",
    });

    expect(proseDeclaredLane(t, { includeConflicts: true })).toBeUndefined();
  });
});

describe("laneConflicts — prose and frontmatter disagreeing about who may run a test", () => {
  test("reports a test whose label and prose name different lanes", () => {
    const tree = [
      node("Sol", "Solution", ["A", "B"]),
      node("A", "AssumptionTest", [], { lane: "compute-only", body: "**Lane: humans-required.** five players" }),
      node("B", "AssumptionTest", [], { lane: "compute-only", body: "**Lane: compute-only.** a regex" }),
    ];

    expect(laneConflicts(tree)).toEqual([
      {
        test: "A",
        declared: "humans-required",
        labelled: "compute-only",
        quote: "Lane: humans-required",
        sentence: "Lane: humans-required.",
      },
    ]);
  });

  test("names the direction that actually costs something", () => {
    // Labelled compute-only while its own text says a person is needed: an
    // unattended pass will run this one. The reverse is merely stale.
    const tree = [
      node("Sol", "Solution", ["A"]),
      node("A", "AssumptionTest", [], { lane: "compute-only", body: "**Lane: humans-required.**" }),
    ];

    expect(runnableByCompute(tree).map((t) => t.title)).toEqual(["A"]);
    expect(laneConflicts(tree)[0].labelled).toBe("compute-only");
  });

  test("an unclassified test cannot conflict — it is a declaration, not a disagreement", () => {
    const tree = [
      node("Sol", "Solution", ["A"]),
      node("A", "AssumptionTest", [], { body: "**Lane: compute-only.**" }),
    ];

    expect(laneConflicts(tree)).toEqual([]);
    expect(triageLanes(tree).proseDeclared).toHaveLength(1);
  });

  test("reporting a conflict still does not move the boundary", () => {
    // The report-never-apply rule, extended to the conflict half: surfacing a
    // disagreement must not resolve it in either direction.
    const tree = [
      node("Sol", "Solution", ["A"]),
      node("A", "AssumptionTest", [], { lane: "compute-only", body: "**Lane: humans-required.**" }),
    ];

    laneConflicts(tree);

    expect(tree[1].lane).toBe("compute-only");
    expect(runnableByCompute(tree).map((t) => t.title)).toEqual(["A"]);
  });
});

describe("triageLanes surfaces both new readings", () => {
  test("carries conflicts and ambiguities alongside the clean declarations", () => {
    const tree = [
      node("Sol", "Solution", ["A", "B", "C"]),
      node("A", "AssumptionTest", [], { body: "**Lane: compute-only.**" }),
      node("B", "AssumptionTest", [], { lane: "compute-only", body: "**Lane: humans-required.**" }),
      node("C", "AssumptionTest", [], { body: "**Lane: compute-only for the census, humans-required after.**" }),
    ];

    const t = triageLanes(tree);

    expect(t.proseDeclared).toEqual([
      { test: "A", lane: "compute-only", quote: "Lane: compute-only", sentence: "Lane: compute-only." },
    ]);
    expect(t.laneConflicts).toEqual([
      {
        test: "B",
        declared: "humans-required",
        labelled: "compute-only",
        quote: "Lane: humans-required",
        sentence: "Lane: humans-required.",
      },
    ]);
    expect(t.proseAmbiguous).toEqual([
      {
        test: "C",
        quote: "Lane: compute-only for the census, humans-required after.",
        names: ["compute-only", "humans-required"],
      },
    ]);
  });

  test("a test with an ambiguous declaration is not offered as a paste-ready classification", () => {
    const tree = [
      node("Sol", "Solution", ["C"]),
      node("C", "AssumptionTest", [], { body: "**Lane: compute-only for the census, humans-required after.**" }),
    ];

    expect(triageLanes(tree).proseDeclared).toEqual([]);
  });
});

describe("proseDeclaredLane does NOT make a test runnable — the invariant that matters", () => {
  test("a prose declaration of compute-only leaves the test unrunnable and unclassified", () => {
    const tree = [
      node("Sol", "Solution", ["A"]),
      node("A", "AssumptionTest", [], { body: "**Lane: compute-only.** replays a git history" }),
    ];

    // This is the whole point of reporting rather than applying: the tool
    // surfaces that a human already wrote the answer down, and still refuses
    // to act on prose. Only `ost-agent lane --set` moves the boundary.
    expect(runnableByCompute(tree)).toEqual([]);
    expect(triageLanes(tree).unlabelled).toEqual(["A"]);
    expect(triageLanes(tree).totals.labelled).toBe(0);
  });

  test("triage lists the prose-declared tests separately, with what each one claims", () => {
    const tree = [
      node("Sol", "Solution", ["A", "B", "C"]),
      node("A", "AssumptionTest", [], { body: "**Lane: compute-only.**" }),
      node("B", "AssumptionTest", [], { body: "no declaration here" }),
      node("C", "AssumptionTest", [], { lane: "compute-only", body: "**Lane: compute-only.**" }),
    ];

    const t = triageLanes(tree);

    expect(t.proseDeclared).toEqual([
      { test: "A", lane: "compute-only", quote: "Lane: compute-only", sentence: "Lane: compute-only." },
    ]);
  });
});
