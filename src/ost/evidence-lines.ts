/**
 * Evidence lines — the `## Evidence` entries `ost_add_evidence` writes.
 *
 * One line per piece of evidence that arrived after a node was written, saying
 * what it is, how it bears on the node, and — since 2026-12-29 — whether it
 * supports the node, contradicts it, or leaves it unclear. The direction is
 * what lets evidence count on its own: a test can keep passing a bar that
 * measures the wrong thing (sign-ups, not use) while reports that the idea is
 * not working pile up beside it. Contradicting evidence counts toward the
 * standing of every node above it (`eval/standing.ts`), the same as a refuted
 * test does, so the idea is reopened by the reports themselves.
 */
import type { OstNode } from "./node.js";
import { entriesUnder, EVIDENCE_HEADING } from "./headings.js";

export const EVIDENCE_BEARINGS = ["supports", "contradicts", "unclear"] as const;
export type EvidenceBearing = (typeof EVIDENCE_BEARINGS)[number];

/** The layers evidence may be attached to. */
export const EVIDENCE_LAYERS: readonly OstNode["layer"][] = ["Opportunity", "Solution", "Assumption", "AssumptionTest"];

export interface EvidenceLine {
  on: string;
  evidence: string;
  why: string;
  bears?: EvidenceBearing;
}

export function formatEvidenceLine(e: EvidenceLine): string {
  return `- ${e.on} ${e.evidence} \u2014 ${e.why}${e.bears ? ` [bears: ${e.bears}]` : ""}`;
}

const LINE = /^-?\s*(\d{4}-\d{2}-\d{2})\s+(.+?)\s+\u2014\s+(.*?)\s*(?:\[bears: (supports|contradicts|unclear)\])?\s*$/i;

export function parseEvidenceLine(line: string): EvidenceLine | null {
  const m = LINE.exec(line.trim());
  if (!m) return null;
  return { on: m[1], evidence: m[2].trim(), why: m[3].trim(), bears: m[4]?.toLowerCase() as EvidenceBearing | undefined };
}

/** The evidence attached to a node that it says contradicts it. */
export function contradictingEvidence(node: OstNode): string[] {
  const out: string[] = [];
  for (const entry of entriesUnder(node.body ?? "", EVIDENCE_HEADING)) {
    const e = parseEvidenceLine(entry);
    if (e?.bears === "contradicts") out.push(e.evidence);
  }
  return out;
}
