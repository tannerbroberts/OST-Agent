/**
 * The statistics the harness gate decides with. Small and dependency-free so
 * every number in a verdict can be recomputed by hand from the ledger.
 *
 * **The test is a paired sign-flip permutation test.** Each held-out task gives
 * one difference, candidate minus baseline (sign-adjusted so positive is
 * better). Under the null that the candidate is no better, each difference is
 * as likely to have come out with the opposite sign, so the p-value is the
 * share of the 2^n sign assignments whose mean is at least the observed mean.
 * It assumes nothing about the scores' distribution — they are bounded, often
 * skewed, and few — and pairing by task removes the largest source of variance,
 * which is that some tasks are simply harder than others.
 */

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((s, x) => s + x, 0) / xs.length;
}

/** Sample standard deviation (n − 1). NaN below two values. */
export function sampleSd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/**
 * Pooled within-group standard deviation: the run-to-run spread of the same
 * harness on the same task, with task difficulty removed. Groups with fewer
 * than two values contribute nothing. NaN when no group has two.
 */
export function pooledWithinSd(groups: readonly (readonly number[])[]): { sd: number; df: number } {
  let ss = 0;
  let df = 0;
  for (const g of groups) {
    if (g.length < 2) continue;
    const m = mean(g);
    ss += g.reduce((s, x) => s + (x - m) ** 2, 0);
    df += g.length - 1;
  }
  return { sd: df === 0 ? NaN : Math.sqrt(ss / df), df };
}

/** mulberry32 — a seeded PRNG, so a sampled p-value is reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SignFlipResult {
  readonly n: number;
  readonly observedMean: number;
  /** One-sided: P(mean ≥ observed | no improvement). */
  readonly p: number;
  readonly exact: boolean;
  /** The smallest p-value this many tasks can ever produce (exact test: 2^-n). */
  readonly minAttainableP: number;
}

/**
 * One-sided paired sign-flip test that the mean difference is greater than zero.
 * Exact enumeration up to `exactUpTo` tasks; above that, `draws` seeded samples
 * with the +1 correction so a sampled p is never zero.
 */
export function signFlipTest(
  diffs: readonly number[],
  opts: { exactUpTo: number; draws: number; seed: number },
): SignFlipResult {
  const n = diffs.length;
  if (n === 0) return { n, observedMean: NaN, p: 1, exact: true, minAttainableP: 1 };
  const observed = diffs.reduce((s, d) => s + d, 0);
  // Compare sums, not means; tolerate float noise so a tie counts as "at least".
  const eps = 1e-12 * Math.max(1, Math.abs(observed));
  if (n <= opts.exactUpTo) {
    let atLeast = 0;
    const total = 2 ** n;
    for (let mask = 0; mask < total; mask++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += mask & (1 << i) ? -diffs[i]! : diffs[i]!;
      if (s >= observed - eps) atLeast++;
    }
    return { n, observedMean: observed / n, p: atLeast / total, exact: true, minAttainableP: 1 / total };
  }
  const rand = seededRandom(opts.seed);
  let atLeast = 0;
  for (let d = 0; d < opts.draws; d++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += rand() < 0.5 ? -diffs[i]! : diffs[i]!;
    if (s >= observed - eps) atLeast++;
  }
  return { n, observedMean: observed / n, p: (atLeast + 1) / (opts.draws + 1), exact: false, minAttainableP: 1 / (opts.draws + 1) };
}

/**
 * Inverse of the standard normal CDF (Acklam's rational approximation, relative
 * error under 1.2e-9) — used only for the power estimate, never for the verdict.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error(`normalQuantile: p must be in (0, 1), got ${p}`);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/**
 * Tasks needed to detect a true mean improvement `effect` with probability
 * `power` at one-sided level `alpha`, when per-task differences have standard
 * deviation `sdDiff`. Normal approximation, floored at the count below which the
 * exact test cannot reach `alpha` at all.
 */
export function tasksNeeded(effect: number, sdDiff: number, alpha: number, power: number): number {
  // The exact test's smallest p is 2^-n, and the gate passes at p ≤ alpha.
  const floor = Math.ceil(Math.log2(1 / alpha) - 1e-12);
  if (!(effect > 0) || !(sdDiff >= 0)) return Infinity;
  if (sdDiff === 0) return floor;
  const z = normalQuantile(1 - alpha) + normalQuantile(power);
  return Math.max(floor, Math.ceil(((z * sdDiff) / effect) ** 2));
}

/** The smallest true improvement `n` tasks detect with probability `power` (same approximation). */
export function minimumDetectableEffect(n: number, sdDiff: number, alpha: number, power: number): number {
  if (n <= 0 || !(sdDiff >= 0)) return Infinity;
  return ((normalQuantile(1 - alpha) + normalQuantile(power)) * sdDiff) / Math.sqrt(n);
}
