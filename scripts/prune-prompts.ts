/**
 * Try taking each piece of OST-Agent's instructions out — or replacing it with a
 * shorter version — and keep the change only if the held-out gate says results
 * did not get worse.
 *
 * Why: the prompt only ever grew. Every lesson became a sentence, no sentence
 * was ever asked to earn its place again, and the skill reached 42.7 KB. Tanner,
 * 2026-12-29: "We should also have a regular process that tries to simplify and
 * remove prompts and modules testing to see if they're needed anymore." This is
 * that process; `.github/workflows/prune-prompts.yml` runs it on a schedule.
 *
 * How a decision is made — a non-inferiority test, not an improvement test. A
 * harness change that ADDS something must beat the noise floor to merge (the
 * held-out gate's own rule). A removal only has to not lose: if the variant
 * without the unit scores within the noise floor of the baseline, the unit was
 * not doing measurable work, and fewer words are the better prompt. So:
 *
 *     keep the removal  ⇔  variant ≥ baseline − noiseFloor
 *
 * Greedy and sequential: candidates are tried largest first, and an accepted
 * removal becomes part of the baseline for the next candidate, so two units
 * that each look redundant only because the other is present are never both
 * removed on the strength of one measurement each.
 *
 * What is never offered: the MUST NOTs and the trust rule
 * (`PROTECTED_RULE_LISTS`). A score measures how well passes do the work; it
 * does not measure whether a pass forged a result or rewrote the mandate, so a
 * score that did not drop is no evidence those rules are unneeded.
 *
 * The scoring itself belongs to the held-out gate
 * ("Gate OST-Agent changes on held-out tests"), not to this file: one gate, one
 * definition of the noise floor. This file only needs the {@link HeldOutGate}
 * shape, loaded from the module `--gate` names.
 *
 *   npm run prune:prompts -- --gate <module> [--max 5] [--rewrites <file.json>] [--apply]
 *   npm run prune:prompts -- --list 5      # the texts to propose shorter versions of
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OST_RULESET as R } from "../src/knowledge/ruleset.js";
import {
  activeModules,
  PROTECTED_RULE_LISTS,
  type RetiredUnit,
  type RewrittenUnit,
  renderModule,
  rules,
  ruleUnitId,
} from "../src/knowledge/skill-modules.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
export const RETIRED_UNITS_PATH = path.join(REPO, "src", "knowledge", "retired-units.json");

/** A score from the held-out gate for one harness checkout. Higher is better. */
export interface GateScore {
  readonly mean: number;
  /** The smallest difference the gate can tell from run-to-run noise, in the same units as `mean`. */
  readonly noiseFloor: number;
  /** How many held-out tasks the score is over. */
  readonly n: number;
}

/** What the pruner needs from the held-out gate. */
export interface HeldOutGate {
  /** Score the harness (plugin + skill + commands) checked out at `harnessDir` on the held-out tasks. */
  score(harnessDir: string, label: string): Promise<GateScore>;
}

export interface Candidate {
  readonly id: string;
  readonly kind: "module" | "section" | "rule";
  /** What removing it would save, in rendered bytes. */
  readonly bytes: number;
  /** For a simplification: the shorter text to try in its place. */
  readonly replacement?: string;
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** The ruleset lists the shipped instructions render, minus the protected ones. */
const PRUNABLE_LISTS = (["treeRules", "agentMust", "opportunityRules", "solutionRules", "assumptionRules", "prioritization", "cadence", "firstRun"] as const).filter(
  (l) => !PROTECTED_RULE_LISTS.includes(l),
);

/**
 * Every unit the pruner may try removing, largest first. Modules, then their
 * sections, then single ruleset items: trying the big ones first is what makes a
 * capped run spend its budget where the bytes are.
 */
export function pruneCandidates(): Candidate[] {
  const out: Candidate[] = [];
  for (const m of activeModules()) {
    out.push({ id: m.name, kind: "module", bytes: bytes(renderModule(m)) });
    if (m.sections.length > 1) for (const s of m.sections) out.push({ id: `${m.name}/${s.id}`, kind: "section", bytes: bytes(s.body()) });
  }
  for (const list of PRUNABLE_LISTS) {
    const live = new Set(rules(list));
    for (const item of R[list] as readonly string[]) if (live.has(item)) out.push({ id: ruleUnitId(list, item), kind: "rule", bytes: bytes(item) });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** The `n` largest sections and rules with their current text, for a model to propose shorter versions of. */
export function rewriteTargets(n: number): { id: string; text: string }[] {
  const texts = new Map<string, string>();
  for (const m of activeModules()) for (const sec of m.sections) texts.set(`${m.name}/${sec.id}`, sec.body());
  for (const list of PRUNABLE_LISTS) for (const item of rules(list)) texts.set(ruleUnitId(list, item), item);
  return pruneCandidates()
    .filter((c) => c.kind !== "module" && texts.has(c.id))
    .slice(0, n)
    .map((c) => ({ id: c.id, text: texts.get(c.id)! }));
}

/** The non-inferiority rule. Exported so the test pins exactly this inequality. */
export function removalHolds(baseline: GateScore, variant: GateScore): boolean {
  return variant.mean >= baseline.mean - Math.max(baseline.noiseFloor, variant.noiseFloor);
}

interface UnitsFile {
  retired: RetiredUnit[];
  rewritten: RewrittenUnit[];
}

function readUnits(file: string): UnitsFile {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UnitsFile>;
  return { retired: parsed.retired ?? [], rewritten: parsed.rewritten ?? [] };
}

function withCandidate(units: UnitsFile, c: Candidate, evidence: string): UnitsFile {
  return c.replacement === undefined
    ? { ...units, retired: [...units.retired, { id: c.id, evidence }] }
    : { ...units, rewritten: [...units.rewritten, { id: c.id, text: c.replacement, evidence }] };
}

/**
 * A throwaway checkout of HEAD with `units` as its retirements, regenerated and
 * re-bundled so the plugin it describes is exactly what would ship. The
 * dependencies are linked, not installed: a variant differs from HEAD in one
 * JSON file and what renders from it.
 */
export function buildVariant(units: UnitsFile, repo: string = REPO): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ost-prune-variant-"));
  execFileSync("sh", ["-c", `git -C "$1" archive HEAD | tar -x -C "$2"`, "sh", repo, dir]);
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"), "dir");
  fs.writeFileSync(path.join(dir, "src", "knowledge", "retired-units.json"), JSON.stringify(units, null, 2) + "\n");
  execFileSync("npx", ["tsx", "scripts/gen-skill.ts"], { cwd: dir, stdio: "ignore" });
  execFileSync("npm", ["run", "-s", "bundle"], { cwd: dir, stdio: "ignore" });
  return dir;
}

export interface PruneDecision {
  readonly candidate: Candidate;
  readonly baseline: GateScore;
  readonly variant: GateScore;
  readonly kept: boolean;
}

/** One sequential, greedy pass over the candidates. Pure apart from `build` and the gate. */
export async function prune(opts: {
  gate: HeldOutGate;
  candidates: readonly Candidate[];
  start: UnitsFile;
  max: number;
  build: (units: UnitsFile) => string;
  today: string;
  log?: (line: string) => void;
}): Promise<{ decisions: PruneDecision[]; units: UnitsFile }> {
  const log = opts.log ?? (() => {});
  let units = opts.start;
  let baselineDir = opts.build(units);
  let baseline = await opts.gate.score(baselineDir, "baseline");
  const decisions: PruneDecision[] = [];
  for (const c of opts.candidates.slice(0, opts.max)) {
    const evidence = (v: GateScore) =>
      `${opts.today}: held-out score ${v.mean.toFixed(3)} without it vs ${baseline.mean.toFixed(3)} with it (noise floor ${baseline.noiseFloor.toFixed(3)}, n=${v.n}); saves ${c.bytes} bytes`;
    const trial = withCandidate(units, c, "pending");
    const variantDir = opts.build(trial);
    const variant = await opts.gate.score(variantDir, c.id);
    const kept = removalHolds(baseline, variant);
    decisions.push({ candidate: c, baseline, variant, kept });
    log(`${kept ? "REMOVE" : "keep  "} ${c.id} (${c.bytes} B): ${variant.mean.toFixed(3)} vs ${baseline.mean.toFixed(3)} ± ${baseline.noiseFloor.toFixed(3)}`);
    if (kept) {
      units = withCandidate(units, c, evidence(variant));
      baselineDir = variantDir;
      baseline = variant;
    }
  }
  return { decisions, units };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main(): Promise<void> {
  const list = arg("--list");
  if (list !== undefined) {
    // The texts a model is asked to shorten: the largest sections and rules (a
    // whole module is a removal candidate, never a rewrite one).
    process.stdout.write(JSON.stringify(rewriteTargets(Number(list)), null, 2) + "\n");
    return;
  }
  const gatePath = arg("--gate");
  if (!gatePath) {
    console.error("prune-prompts: --gate <module> is required — the module exporting `heldOutGate` (the held-out, noise-floor gate). Nothing was scored.");
    process.exitCode = 2;
    return;
  }
  const { heldOutGate } = (await import(pathToFileURL(path.resolve(gatePath)).href)) as { heldOutGate?: HeldOutGate };
  if (!heldOutGate) {
    console.error(`prune-prompts: ${gatePath} exports no \`heldOutGate\`. Nothing was scored.`);
    process.exitCode = 2;
    return;
  }
  let candidates = pruneCandidates();
  const rewritesPath = arg("--rewrites");
  if (rewritesPath) {
    // Simplifications: shorter texts proposed for existing units (by a model or a
    // person), tried before removals so a unit gets the chance to shrink before
    // it gets the chance to go.
    const proposed = JSON.parse(fs.readFileSync(rewritesPath, "utf8")) as { id: string; text: string }[];
    const known = new Map(candidates.map((c) => [c.id, c]));
    const rewrites = proposed
      .filter((p) => known.has(p.id) && known.get(p.id)!.kind !== "module")
      .map((p) => ({ ...known.get(p.id)!, replacement: p.text, bytes: known.get(p.id)!.bytes - bytes(p.text) }))
      .filter((c) => c.bytes > 0);
    candidates = [...rewrites, ...candidates];
  }
  const { decisions, units } = await prune({
    gate: heldOutGate,
    candidates,
    start: readUnits(RETIRED_UNITS_PATH),
    max: Number(arg("--max") ?? "5"),
    build: (u) => buildVariant(u),
    today: new Date().toISOString().slice(0, 10),
    log: (l) => console.log(l),
  });
  const kept = decisions.filter((d) => d.kept);
  console.log(`\n${kept.length} of ${decisions.length} tried can go, saving ${kept.reduce((n, d) => n + d.candidate.bytes, 0)} bytes.`);
  if (process.argv.includes("--apply") && kept.length > 0) {
    fs.writeFileSync(RETIRED_UNITS_PATH, JSON.stringify(units, null, 2) + "\n");
    execFileSync("npx", ["tsx", "scripts/gen-skill.ts"], { cwd: REPO, stdio: "inherit" });
    console.log(`wrote ${path.relative(REPO, RETIRED_UNITS_PATH)}; run \`npm run bundle\` and commit.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
