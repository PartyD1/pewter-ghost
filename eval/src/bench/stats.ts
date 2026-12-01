/**
 * Statistics for the benchmark (pure, seeded, no dependencies).
 *
 *  - wilson: 95% interval for a proportion (good at small n and near 0 / 1)
 *  - quantile, bootstrap: percentile intervals for any statistic (seeded RNG,
 *    so a report is reproducible)
 *  - mcnemar: exact paired test for two configurations scored on the same cases
 *  - mannWhitney: rank test for two latency samples (normal approximation, tie-corrected)
 *  - holm: family-wise correction when many cells are tested against one baseline
 *  - pairedDiff: difference of two paired success rates with a bootstrap interval
 *  - pareto: the cells no other cell beats on both quality and latency
 */

export interface Interval {
  est: number;
  lo: number;
  hi: number;
}

export interface Proportion extends Interval {
  k: number;
  n: number;
}

/** Wilson score interval; n = 0 gives NaN. */
export function wilson(k: number, n: number, z = 1.959964): Proportion {
  if (n <= 0) return { k, n, est: NaN, lo: NaN, hi: NaN };
  const p = k / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return { k, n, est: p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

export const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function sd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Linear-interpolated quantile of an ascending array (type 7, as R and numpy). */
export function quantileSorted(sorted: readonly number[], q: number): number {
  if (!sorted.length) return NaN;
  const h = (sorted.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

export const quantile = (xs: readonly number[], q: number): number => quantileSorted([...xs].sort((a, b) => a - b), q);

/** mulberry32: small seeded PRNG in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BootstrapOptions {
  iters?: number;
  seed?: number;
  /** Two-sided level (default 0.95). */
  level?: number;
}

/** Percentile bootstrap interval of `stat` over `xs`. */
export function bootstrap<T>(xs: readonly T[], stat: (sample: readonly T[]) => number, o: BootstrapOptions = {}): Interval {
  const est = stat(xs);
  if (xs.length < 2) return { est, lo: NaN, hi: NaN };
  const iters = o.iters ?? 2000;
  const r = rng(o.seed ?? 1);
  const vals: number[] = [];
  const buf = new Array<T>(xs.length);
  for (let i = 0; i < iters; i++) {
    for (let j = 0; j < xs.length; j++) buf[j] = xs[Math.floor(r() * xs.length)];
    const v = stat(buf);
    if (Number.isFinite(v)) vals.push(v);
  }
  vals.sort((a, b) => a - b);
  const a = (1 - (o.level ?? 0.95)) / 2;
  return { est, lo: quantileSorted(vals, a), hi: quantileSorted(vals, 1 - a) };
}

/** log Gamma (Lanczos), for binomial coefficients. */
function logGamma(x: number): number {
  const g = 7;
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

const logChoose = (n: number, k: number) => logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);

/** Exact two-sided binomial test of k successes in n at p = 0.5. */
export function binomTwoSided(k: number, n: number): number {
  if (n === 0) return 1;
  const lo = Math.min(k, n - k);
  let tail = 0;
  for (let i = 0; i <= lo; i++) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

export interface McNemar {
  /** Cases A passed and B failed. */
  b: number;
  /** Cases A failed and B passed. */
  c: number;
  p: number;
}

/** Exact McNemar test on paired pass/fail outcomes (same cases, two configurations). */
export function mcnemar(a: readonly boolean[], b: readonly boolean[]): McNemar {
  if (a.length !== b.length) throw new Error("mcnemar: paired samples must have the same length");
  let onlyA = 0;
  let onlyB = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] && !b[i]) onlyA++;
    else if (!a[i] && b[i]) onlyB++;
  }
  return { b: onlyA, c: onlyB, p: binomTwoSided(onlyA, onlyA + onlyB) };
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export interface MannWhitney {
  u: number;
  z: number;
  p: number;
  /** P(a < b) + 0.5 P(a = b): 0.5 = no difference; > 0.5 = a tends to be smaller. */
  probALess: number;
}

/** Two-sided Mann-Whitney U (normal approximation with tie correction). */
export function mannWhitney(a: readonly number[], b: readonly number[]): MannWhitney {
  const n1 = a.length;
  const n2 = b.length;
  if (!n1 || !n2) return { u: NaN, z: NaN, p: NaN, probALess: NaN };
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array<number>(all.length);
  let tieSum = 0;
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = r;
    const t = j - i + 1;
    tieSum += t ** 3 - t;
    i = j + 1;
  }
  let r1 = 0;
  all.forEach((x, i) => {
    if (x.g === 0) r1 += ranks[i];
  });
  const u1 = r1 - (n1 * (n1 + 1)) / 2;
  const n = n1 + n2;
  const mu = (n1 * n2) / 2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tieSum / (n * (n - 1))));
  const z = sigma > 0 ? (u1 - mu) / sigma : 0;
  return { u: u1, z, p: sigma > 0 ? 2 * (1 - normCdf(Math.abs(z))) : 1, probALess: 1 - u1 / (n1 * n2) };
}

/** Holm-Bonferroni adjusted p-values (same order as the input). */
export function holm(ps: readonly number[]): number[] {
  const idx = ps.map((p, i) => ({ p, i })).filter((x) => Number.isFinite(x.p)).sort((x, y) => x.p - y.p);
  const out = ps.map((p) => (Number.isFinite(p) ? 1 : NaN));
  let run = 0;
  idx.forEach((x, rank) => {
    run = Math.max(run, Math.min(1, (idx.length - rank) * x.p));
    out[x.i] = run;
  });
  return out;
}

/** B rate minus A rate on paired outcomes, with a paired bootstrap interval. */
export function pairedDiff(a: readonly boolean[], b: readonly boolean[], o: BootstrapOptions = {}): Interval {
  if (a.length !== b.length) throw new Error("pairedDiff: paired samples must have the same length");
  const pairs = a.map((x, i) => (b[i] ? 1 : 0) - (x ? 1 : 0));
  return bootstrap(pairs, (s) => mean(s), o);
}

/**
 * Indices of the Pareto front: points that no other point beats on both axes
 * (higher quality and lower cost), ties kept.
 */
export function pareto(points: readonly { quality: number; cost: number }[]): number[] {
  const ok = (p: { quality: number; cost: number }) => Number.isFinite(p.quality) && Number.isFinite(p.cost);
  return points
    .map((p, i) => ({ p, i }))
    .filter(({ p, i }) => ok(p) && !points.some((q, j) => j !== i && ok(q) && q.quality >= p.quality && q.cost <= p.cost && (q.quality > p.quality || q.cost < p.cost)))
    .map(({ i }) => i);
}

/** Share of items whose outcome is the same across every repeat (1 = fully stable). */
export function stability(outcomes: readonly (readonly (boolean | undefined)[])[]): Proportion {
  let same = 0;
  let n = 0;
  for (const reps of outcomes) {
    const seen = reps.filter((x): x is boolean => x !== undefined);
    if (seen.length < 2) continue;
    n++;
    if (seen.every((x) => x === seen[0])) same++;
  }
  return wilson(same, n);
}
