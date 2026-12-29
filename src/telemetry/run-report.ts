/**
 * The run report — one record per run, joining what the trace MEASURED with what
 * the host and the agent DECLARED about the same run.
 *
 * The usage trace (`usage.ts`) records every call a session made, but it records
 * them one at a time, and nothing in the product folded a session back into the
 * answer an operator running OST-Agent on many goals actually asks: what did this
 * run do, where did it fight the surface, and what did it cost? Cost is the half
 * the server can never see — it holds no model, so tokens and wall-clock spent
 * thinking live only in the host that drove the session. And "where did it guess"
 * is a fact only the agent holds.
 *
 * So a report has three sections and never blurs them:
 *
 *   - `measured`: computed from the trace alone, for one session. Calls, failures,
 *     refusals by family, recoveries, nodes created and touched. Nobody can author
 *     these by claiming them.
 *   - `host`: what the host that drove the run DECLARED it cost — tokens, tool uses,
 *     duration, model. Passed through as declared, labelled as such, and never used
 *     to compute a measured field.
 *   - `account`: what the agent DECLARED about its own run — where it was stuck,
 *     where it guessed, which rule it found itself in conflict with. A narrated
 *     account, honest or not, kept beside the trace so the two can disagree in the
 *     open; the trace is the one that cannot flatter itself.
 *
 * Bounded like every other surface here: each declared list keeps at most
 * {@link RUN_REPORT_LIMITS.accountItems} items of at most
 * {@link RUN_REPORT_LIMITS.itemChars} characters, and failure families at most
 * {@link RUN_REPORT_LIMITS.families}, with the hidden count named — a cap must
 * never read as amnesty.
 */
import fs from "node:fs";
import path from "node:path";
import { classifyFailure } from "./failure-kind.js";
import type { UsageEvent } from "./usage.js";
import { usageLogPath } from "./usage.js";

export const RUN_REPORT_LIMITS = {
  /** Items kept per declared account list (stuck, guesses, ruleConflicts). */
  accountItems: 20,
  /** Characters kept per declared item. */
  itemChars: 300,
  /** Failure families listed in the report. */
  families: 8,
  /** A failed call followed by the same tool succeeding within this many calls counts as recovered. */
  recoveryWindow: 3,
} as const;

/** What the host that drove the run declares it cost. Every field optional: absent is honest. */
export interface HostDeclaration {
  model?: string;
  tokens?: { input?: number; output?: number; total?: number };
  toolUses?: number;
  durationMs?: number;
}

/** What the agent declares about its own run. */
export interface AgentAccount {
  stuck: string[];
  guesses: string[];
  ruleConflicts: string[];
  /** Items dropped by the caps, per list, so a cap is never silent. */
  hidden: { stuck: number; guesses: number; ruleConflicts: number };
}

export interface FailureFamilyCount {
  /** `classifyFailure`'s family id, or `unclassified`. */
  family: string;
  kind: string;
  calls: number;
  tools: string[];
  /** One redacted, truncated error message seen in this family. */
  example: string;
}

export interface RunReport {
  session: string;
  from: string;
  to: string;
  spanMs: number;
  measured: {
    calls: number;
    ok: number;
    failed: number;
    denied: number;
    recovered: number;
    unrecovered: number;
    byTool: { tool: string; calls: number; failed: number }[];
    failureFamilies: FailureFamilyCount[];
    hiddenFamilies: number;
    nodesCreated: number;
    nodesTouched: number;
    /** Calls whose write dropped or lost a declared frontmatter field — a defect that leaves calls green. */
    fieldDefects: number;
  };
  host?: HostDeclaration;
  account?: AgentAccount;
  /** Ratios over the measured section, plus per-node cost when the host declared tokens. */
  derived: {
    failureRate: number | null;
    callsPerNode: number | null;
    tokensPerNode: number | null;
  };
}

/** Every session id the trace holds, oldest first-seen first. */
export function sessionsInTrace(events: readonly UsageEvent[]): string[] {
  const seen: string[] = [];
  for (const e of events) if (e.session && !seen.includes(e.session)) seen.push(e.session);
  return seen;
}

function capList(value: unknown): { kept: string[]; hidden: number } {
  if (!Array.isArray(value)) return { kept: [], hidden: 0 };
  const items = value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => {
    const one = v.replace(/\s+/g, " ").trim();
    return one.length > RUN_REPORT_LIMITS.itemChars ? `${one.slice(0, RUN_REPORT_LIMITS.itemChars - 1)}…` : one;
  });
  return { kept: items.slice(0, RUN_REPORT_LIMITS.accountItems), hidden: Math.max(0, items.length - RUN_REPORT_LIMITS.accountItems) };
}

function nonNegative(n: unknown): number | undefined {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Read a host declaration file: `{ model, tokens: {input, output, total}, toolUses,
 * durationMs, account: { stuck, guesses, ruleConflicts } }`. Unknown keys are
 * ignored and named; a wrongly typed value is dropped and named rather than coerced.
 */
export function parseDeclaration(raw: unknown): { host?: HostDeclaration; account?: AgentAccount; problems: string[] } {
  const problems: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problems: ["declaration is not a JSON object"] };
  const o = raw as Record<string, unknown>;
  const known = new Set(["model", "tokens", "toolUses", "durationMs", "account"]);
  for (const k of Object.keys(o)) if (!known.has(k)) problems.push(`unknown key ignored: ${k}`);

  const host: HostDeclaration = {};
  if (o.model !== undefined) {
    if (typeof o.model === "string" && o.model.trim()) host.model = o.model.trim().slice(0, 80);
    else problems.push("model must be a non-empty string");
  }
  if (o.tokens !== undefined) {
    if (o.tokens && typeof o.tokens === "object" && !Array.isArray(o.tokens)) {
      const t = o.tokens as Record<string, unknown>;
      const tokens: HostDeclaration["tokens"] = {};
      for (const key of ["input", "output", "total"] as const) {
        if (t[key] === undefined) continue;
        const n = nonNegative(t[key]);
        if (n === undefined) problems.push(`tokens.${key} must be a non-negative number`);
        else tokens[key] = n;
      }
      if (Object.keys(tokens).length > 0) host.tokens = tokens;
    } else problems.push("tokens must be an object");
  }
  for (const key of ["toolUses", "durationMs"] as const) {
    if (o[key] === undefined) continue;
    const n = nonNegative(o[key]);
    if (n === undefined) problems.push(`${key} must be a non-negative number`);
    else host[key] = n;
  }

  let account: AgentAccount | undefined;
  if (o.account !== undefined) {
    if (o.account && typeof o.account === "object" && !Array.isArray(o.account)) {
      const a = o.account as Record<string, unknown>;
      const stuck = capList(a.stuck);
      const guesses = capList(a.guesses);
      const ruleConflicts = capList(a.ruleConflicts);
      account = {
        stuck: stuck.kept,
        guesses: guesses.kept,
        ruleConflicts: ruleConflicts.kept,
        hidden: { stuck: stuck.hidden, guesses: guesses.hidden, ruleConflicts: ruleConflicts.hidden },
      };
    } else problems.push("account must be an object");
  }
  return { host: Object.keys(host).length > 0 ? host : undefined, account, problems };
}

/**
 * Fold one session's trace into a report. Returns `null` when the trace holds no
 * call for that session — "no such run" is not a run that did nothing.
 */
export function buildRunReport(
  events: readonly UsageEvent[],
  session: string,
  declared: { host?: HostDeclaration; account?: AgentAccount } = {},
): RunReport | null {
  const mine = events.filter((e) => e.session === session);
  if (mine.length === 0) return null;
  const times = mine.map((e) => Date.parse(e.ts)).filter((t) => Number.isFinite(t));
  const from = new Date(Math.min(...times)).toISOString();
  const to = new Date(Math.max(...times)).toISOString();

  const byToolMap = new Map<string, { calls: number; failed: number }>();
  let failed = 0;
  let denied = 0;
  let recovered = 0;
  let nodesCreated = 0;
  let fieldDefects = 0;
  const touched = new Set<string>();
  const families = new Map<string, FailureFamilyCount>();

  mine.forEach((e, i) => {
    const row = byToolMap.get(e.tool) ?? { calls: 0, failed: 0 };
    row.calls += 1;
    nodesCreated += e.wrote?.length ?? 0;
    for (const f of [...(e.wrote ?? []), ...(e.touched ?? [])]) touched.add(f);
    if ((e.lost?.length ?? 0) > 0 || (e.dropped?.length ?? 0) > 0) fieldDefects += 1;
    if (!e.ok) {
      row.failed += 1;
      failed += 1;
      if (e.denied) denied += 1;
      const later = mine.slice(i + 1, i + 1 + RUN_REPORT_LIMITS.recoveryWindow);
      if (later.some((n) => n.tool === e.tool && n.ok)) recovered += 1;
      const c = classifyFailure(e);
      const key = c.family ?? "unclassified";
      const fam = families.get(key) ?? { family: key, kind: c.kind, calls: 0, tools: [], example: (e.err ?? "").slice(0, 200) };
      fam.calls += 1;
      if (!fam.tools.includes(e.tool)) fam.tools.push(e.tool);
      families.set(key, fam);
    }
    byToolMap.set(e.tool, row);
  });

  const allFamilies = [...families.values()].sort((a, b) => b.calls - a.calls || a.family.localeCompare(b.family));
  const byTool = [...byToolMap.entries()]
    .map(([tool, r]) => ({ tool, ...r }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const calls = mine.length;
  const totalTokens = declared.host?.tokens?.total ?? (declared.host?.tokens?.input !== undefined && declared.host?.tokens?.output !== undefined
    ? declared.host.tokens.input + declared.host.tokens.output
    : undefined);

  return {
    session,
    from,
    to,
    spanMs: Math.max(...times) - Math.min(...times),
    measured: {
      calls,
      ok: calls - failed,
      failed,
      denied,
      recovered,
      unrecovered: failed - recovered,
      byTool,
      failureFamilies: allFamilies.slice(0, RUN_REPORT_LIMITS.families),
      hiddenFamilies: Math.max(0, allFamilies.length - RUN_REPORT_LIMITS.families),
      nodesCreated,
      nodesTouched: touched.size,
      fieldDefects,
    },
    host: declared.host,
    account: declared.account,
    derived: {
      failureRate: calls === 0 ? null : failed / calls,
      callsPerNode: nodesCreated === 0 ? null : calls / nodesCreated,
      tokensPerNode: totalTokens === undefined || nodesCreated === 0 ? null : Math.round(totalTokens / nodesCreated),
    },
  };
}

/** Where sealed reports live: beside the trace they fold, committed with it. */
export function runReportsPath(vaultDir: string): string {
  return path.join(path.dirname(usageLogPath(vaultDir)), "runs.jsonl");
}

/** Append one report. Unlike the trace this is asked for by a person, so a failure throws. */
export function appendRunReport(vaultDir: string, report: RunReport): string {
  const file = runReportsPath(vaultDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ...report, sealed: new Date().toISOString() })}\n`, "utf8");
  return file;
}

function pct(n: number | null): string {
  return n === null ? "n/a" : `${Math.round(n * 100)}%`;
}

export function formatRunReport(r: RunReport): string {
  const m = r.measured;
  const lines: string[] = [];
  lines.push(`Run ${r.session}`);
  lines.push(`  ${r.from} → ${r.to} (${Math.round(r.spanMs / 1000)}s between first and last call)`);
  lines.push("");
  lines.push("Measured (from the usage trace — nobody authored these):");
  lines.push(`  calls ${m.calls}: ${m.ok} ok, ${m.failed} failed (${pct(r.derived.failureRate)}), ${m.denied} denied for want of a grant`);
  lines.push(`  failures recovered by the same tool within ${RUN_REPORT_LIMITS.recoveryWindow} calls: ${m.recovered}; never recovered: ${m.unrecovered}`);
  lines.push(`  nodes created ${m.nodesCreated}, node files touched ${m.nodesTouched}, writes that lost or dropped a field ${m.fieldDefects}`);
  lines.push(`  by tool: ${m.byTool.map((t) => `${t.tool} ${t.calls}${t.failed ? ` (${t.failed} failed)` : ""}`).join(", ")}`);
  if (m.failureFamilies.length > 0) {
    lines.push("  where it fought the surface:");
    for (const f of m.failureFamilies) lines.push(`    ${f.calls}× ${f.family} [${f.kind}] on ${f.tools.join(", ")} — e.g. "${f.example}"`);
    if (m.hiddenFamilies > 0) lines.push(`    …and ${m.hiddenFamilies} more famil${m.hiddenFamilies === 1 ? "y" : "ies"} not shown`);
  }
  lines.push("");
  if (r.host) {
    const t = r.host.tokens;
    const parts: string[] = [];
    if (r.host.model) parts.push(`model ${r.host.model}`);
    if (t) parts.push(`tokens ${[t.input !== undefined ? `in ${t.input}` : "", t.output !== undefined ? `out ${t.output}` : "", t.total !== undefined ? `total ${t.total}` : ""].filter(Boolean).join(", ")}`);
    if (r.host.toolUses !== undefined) parts.push(`${r.host.toolUses} host tool uses`);
    if (r.host.durationMs !== undefined) parts.push(`${Math.round(r.host.durationMs / 1000)}s`);
    lines.push(`Cost (declared by the host, not measured here): ${parts.join("; ")}`);
    if (r.derived.tokensPerNode !== null) lines.push(`  ≈ ${r.derived.tokensPerNode} tokens per node created`);
  } else {
    lines.push("Cost: not declared — the server holds no model, so only the host that drove the run can say what it cost.");
  }
  if (r.account) {
    const a = r.account;
    lines.push("");
    lines.push("The agent's own account (declared, not verified — read it against the measured section):");
    const list = (name: string, items: string[], hidden: number) => {
      lines.push(`  ${name}: ${items.length === 0 ? "none declared" : ""}`);
      for (const i of items) lines.push(`    - ${i}`);
      if (hidden > 0) lines.push(`    …and ${hidden} more not shown`);
    };
    list("stuck", a.stuck, a.hidden.stuck);
    list("guessed", a.guesses, a.hidden.guesses);
    list("rule conflicts", a.ruleConflicts, a.hidden.ruleConflicts);
  }
  return lines.join("\n");
}
