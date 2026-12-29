/**
 * Which changes the gate judges, and which it blocks.
 *
 * Three rules sit around the statistical verdict:
 *
 * - **No moving the goalposts.** A change that touches the harness may not also
 *   touch the gate's own definition (its config, its code). Gate changes land on
 *   their own, where they are judged as what they are.
 * - **The ledger only grows.** Edited, removed or reordered score lines fail the
 *   gate whatever else the change does.
 * - **Enforcement follows the mode.** `telemetry-driven` blocks changes marked as
 *   coming from telemetry-driven improvement work — a branch prefix, a label, or a
 *   commit trailer — and reports on every other harness change without blocking
 *   it, because a hand-made fix to the loop is not the thing the held-out split
 *   protects against, and blocking it on an empty ledger would stop all work.
 *   `all` blocks every harness change; `report-only` blocks nothing.
 *
 * The marker is declared, not proven: improvement work that leaves it off is
 * judged report-only. Closing that door belongs to whatever launches those
 * workers (give them only `improve/` branches), and the gate says so in its
 * report rather than pretending otherwise.
 */
import { isHarnessPath, matchesAny, type HarnessGateConfig } from "./config.js";

export interface ChangeScope {
  readonly harnessFiles: readonly string[];
  readonly guardedFiles: readonly string[];
  readonly ledgerChanged: boolean;
}

export function changeScope(changed: readonly string[], config: HarnessGateConfig): ChangeScope {
  return {
    harnessFiles: changed.filter((f) => isHarnessPath(f, config)),
    guardedFiles: changed.filter((f) => f !== config.ledger && matchesAny(f, config.guardedPaths)),
    ledgerChanged: changed.includes(config.ledger),
  };
}

export interface ChangeContext {
  readonly branch?: string;
  readonly labels?: readonly string[];
  readonly commitMessages?: readonly string[];
}

export interface Enforcement {
  readonly enforced: boolean;
  readonly why: string;
}

/** Does a commit message carry `<trailer>: yes` (or true / 1)? */
export function hasTrailer(message: string, trailer: string): boolean {
  const re = new RegExp(`^${trailer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*(yes|true|1)\\s*$`, "im");
  return re.test(message);
}

export function enforcementFor(ctx: ChangeContext, config: HarnessGateConfig): Enforcement {
  const { mode, branchPrefixes, labels, trailer } = config.enforce;
  if (mode === "report-only") return { enforced: false, why: "mode report-only: the gate never blocks" };
  if (mode === "all") return { enforced: true, why: "mode all: every harness change is gated" };
  const marks: string[] = [];
  const prefix = branchPrefixes.find((p) => ctx.branch?.startsWith(p));
  if (prefix) marks.push(`branch starts with "${prefix}"`);
  const label = labels.find((l) => ctx.labels?.includes(l));
  if (label) marks.push(`label "${label}"`);
  if (ctx.commitMessages?.some((m) => hasTrailer(m, trailer))) marks.push(`a commit carries "${trailer}: yes"`);
  if (marks.length > 0) return { enforced: true, why: `telemetry-driven (${marks.join("; ")}): blocking` };
  return {
    enforced: false,
    why: `not marked telemetry-driven (no ${branchPrefixes.map((p) => `"${p}" branch`).join(" or ")}, no ${labels.map((l) => `"${l}" label`).join(" or ")}, no "${trailer}: yes" trailer): report only`,
  };
}

/** Rule failures that block regardless of mode or scores. */
export function policyViolations(scope: ChangeScope, ledgerAppendProblems: readonly string[]): string[] {
  const out: string[] = [];
  if (scope.harnessFiles.length > 0 && scope.guardedFiles.length > 0) {
    out.push(
      `this change touches the harness (${scope.harnessFiles.slice(0, 3).join(", ")}${scope.harnessFiles.length > 3 ? ", …" : ""}) and the gate's own definition (${scope.guardedFiles.join(", ")}); land gate changes separately`,
    );
  }
  out.push(...ledgerAppendProblems);
  return out;
}
