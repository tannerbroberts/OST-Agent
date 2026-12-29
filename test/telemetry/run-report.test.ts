import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UsageEvent } from "../../src/telemetry/usage.js";
import {
  RUN_REPORT_LIMITS,
  appendRunReport,
  buildRunReport,
  formatRunReport,
  parseDeclaration,
  runReportsPath,
  sessionsInTrace,
} from "../../src/telemetry/run-report.js";

const ev = (over: Partial<UsageEvent>): UsageEvent => ({
  ts: "2026-12-29T10:00:00.000Z",
  tool: "ost_create_node",
  ok: true,
  ms: 5,
  surface: "mcp",
  argBytes: 400,
  session: "mcp-a",
  ...over,
});

describe("run report", () => {
  const trace: UsageEvent[] = [
    ev({ tool: "vault_init", surface: "cli", session: undefined, wrote: ["Outcome.md"] }),
    ev({ ts: "2026-12-29T10:00:01.000Z", tool: "ost_read_tree" }),
    ev({ ts: "2026-12-29T10:00:02.000Z", ok: false, err: "parent not found" }),
    ev({ ts: "2026-12-29T10:00:03.000Z", wrote: ["A.md"] }),
    ev({ ts: "2026-12-29T10:00:04.000Z", tool: "ost_judge_test", ok: false, err: "no bar" }),
    ev({ ts: "2026-12-29T10:00:05.000Z", tool: "ost_edit_node", touched: ["A.md"], lost: ["evidence"] }),
    ev({ ts: "2026-12-29T10:00:09.000Z", session: "mcp-b", tool: "ost_status" }),
  ];

  it("folds only the named session, and measures recoveries separately from failures", () => {
    const r = buildRunReport(trace, "mcp-a")!;
    expect(r.measured.calls).toBe(5);
    expect(r.measured.failed).toBe(2);
    // the create_node failure is followed by a successful create_node; the judge failure never is
    expect(r.measured.recovered).toBe(1);
    expect(r.measured.unrecovered).toBe(1);
    expect(r.measured.nodesCreated).toBe(1);
    expect(r.measured.nodesTouched).toBe(1);
    expect(r.measured.fieldDefects).toBe(1);
    expect([r.from, r.to]).toEqual(["2026-12-29T10:00:01.000Z", "2026-12-29T10:00:05.000Z"]);
    expect(r.derived.callsPerNode).toBe(5);
  });

  it("answers null for a session the trace never saw, rather than an empty run", () => {
    expect(buildRunReport(trace, "mcp-zzz")).toBeNull();
    expect(sessionsInTrace(trace)).toEqual(["mcp-a", "mcp-b"]);
  });

  it("keeps declared cost and the agent's account apart from what was measured", () => {
    const d = parseDeclaration({ model: "m", tokens: { input: 900, output: 100 }, toolUses: 12, account: { stuck: ["x"], guesses: [], ruleConflicts: ["y"] } });
    const r = buildRunReport(trace, "mcp-a", d)!;
    expect(r.host?.tokens).toEqual({ input: 900, output: 100 });
    expect(r.derived.tokensPerNode).toBe(1000);
    expect(r.measured.calls).toBe(5); // a declaration never moves a measured field
    const text = formatRunReport(r);
    expect(text).toContain("declared by the host, not measured here");
    expect(text).toContain("declared, not verified");
  });

  it("drops a wrongly typed declared value and names it instead of coercing it", () => {
    const d = parseDeclaration({ tokens: { total: -5 }, durationMs: "long", surprise: 1 });
    expect(d.host).toBeUndefined();
    expect(d.problems).toEqual(
      expect.arrayContaining(["unknown key ignored: surprise", "tokens.total must be a non-negative number", "durationMs must be a non-negative number"]),
    );
  });

  it("caps the agent's account and names what the cap hid", () => {
    const many = Array.from({ length: RUN_REPORT_LIMITS.accountItems + 3 }, (_, i) => `guess ${i} ${"z".repeat(400)}`);
    const d = parseDeclaration({ account: { guesses: many } });
    expect(d.account?.guesses).toHaveLength(RUN_REPORT_LIMITS.accountItems);
    expect(d.account?.hidden.guesses).toBe(3);
    expect(d.account!.guesses[0]!.length).toBe(RUN_REPORT_LIMITS.itemChars);
    expect(formatRunReport(buildRunReport(trace, "mcp-a", d)!)).toContain("…and 3 more not shown");
  });

  it("appends a sealed report beside the trace", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-report-"));
    const file = appendRunReport(dir, buildRunReport(trace, "mcp-a")!);
    expect(file).toBe(runReportsPath(dir));
    const line = JSON.parse(fs.readFileSync(file, "utf8").trim());
    expect(line.session).toBe("mcp-a");
    expect(typeof line.sealed).toBe("string");
  });
});
