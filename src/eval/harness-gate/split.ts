/**
 * The held-out split — which groups of tasks improvement work may learn from,
 * and which are kept back to judge it.
 *
 * **The unit is the group, not the task.** A group is one project an OST-Agent
 * instance runs on (`dome-bricks`, `mastery-games`); its tasks are the runs and
 * snapshots taken from it. Tasks from one project share a goal, a vocabulary and
 * a history, so a worker that tuned on half of a project's tasks has learned the
 * other half too. Splitting by group is what makes "unseen" mean unseen.
 *
 * **Assignment is a fixed function of the group's name.** `sha256(salt:group)`
 * read as a fraction, compared with `heldOutPercent`. That has two properties a
 * list or a ranked cut would not: adding new groups never moves an old one from
 * one side to the other (a group that slid from dev into held-out would be one
 * improvement work had already seen), and nobody chooses which groups are held
 * out, so nobody can choose the easy ones.
 *
 * **What this module does not do** is keep held-out data out of a worker's
 * reach. It says which side a group is on, and {@link devSplitOnly} is the filter
 * any reader that feeds improvement work must apply; keeping the raw files away
 * from those workers is an access-control job outside this repository.
 */
import crypto from "node:crypto";
import type { HarnessGateConfig } from "./config.js";

export type Split = "heldout" | "dev";

/** The position of a group in [0, 1), from the salted hash of its name. */
export function splitPosition(group: string, salt: string): number {
  const digest = crypto.createHash("sha256").update(`${salt}:${group}`).digest();
  return digest.readUInt32BE(0) / 2 ** 32;
}

export function splitOf(group: string, config: Pick<HarnessGateConfig, "split">): Split {
  return splitPosition(group, config.split.salt) < config.split.heldOutPercent / 100 ? "heldout" : "dev";
}

export function isHeldOut(group: string, config: Pick<HarnessGateConfig, "split">): boolean {
  return splitOf(group, config) === "heldout";
}

/**
 * Keep only what improvement work is allowed to see. Anything that reads
 * telemetry or scores on behalf of a worker proposing harness changes should
 * pass its records through this first.
 */
export function devSplitOnly<T extends { readonly group: string }>(
  records: readonly T[],
  config: Pick<HarnessGateConfig, "split">,
): T[] {
  return records.filter((r) => !isHeldOut(r.group, config));
}
