/**
 * Offline sweep: every target (model x thinking level, or a local filler)
 * answers every eval case `repeats` times; each answer is scored by the
 * suite's own runner (run.ts: schema, coordinates, validator, rules, physics
 * playtest agent, one send-back). This module turns those runs into per-cell
 * statistics with intervals, and paired comparisons against a baseline cell.
 *
 * Intervals: with one repeat, Wilson for rates; with several, a bootstrap over
 * cases of each case's mean outcome (repeats of one case are not independent,
 * so they are never pooled as if they were). Latency percentiles always
 * bootstrap over calls.
 */
import { DEFAULT_CONFIG } from "../../../apps/editor/src/suggest/config";
import type { AgentLike } from "../../../apps/editor/src/verify/playability";
import type { Upstream } from "../../../proxy/src/upstream";
import { CachedCaller, CallCache, UpstreamCaller, type ModelCaller } from "../live";
import { DEFAULT_RUN_CONFIG, runSuite } from "../run";
import type { CaseResult, EvalCase, RunConfig, RunResult } from "../types";
import { bootstrap, mannWhitney, mcnemar, mean, holm, pairedDiff, quantile, stability, wilson, type Interval, type McNemar, type MannWhitney } from "./stats";
import { thinkingApplied, thinkingRequested, type Target } from "./targets";

export interface OfflineOptions {
  repeats: number;
  concurrency: number;
  /** The app's client call budget: answers slower than this are never shown. */
  callTimeoutMs: number;
  agent: AgentLike;
  log: (s: string) => void;
  /** Upstream for an LLM target (live, or a fake in tests). */
  upstream: (t: Target) => Upstream;
  /** On-disk call cache; undefined = no caching. */
  cache?: CallCache;
  refresh?: boolean;
  temperature?: number;
  now?: () => Date;
}

export interface OfflineCell {
  target: Target;
  runs: RunResult[];
  /** Thinking setting the upstream still sent at the end ("-" for local fillers). */
  thinkingApplied: string;
  thinkingRequested: string;
  wallMs: number;
}

export function runConfigFor(t: Target, callTimeoutMs: number, temperature: number, rep: number): RunConfig {
  return {
    ...DEFAULT_RUN_CONFIG,
    name: `bench-${t.id.replace(/[^A-Za-z0-9._@-]+/g, "_")}-r${rep}`,
    model: t.provider === "local" ? t.model : t.id,
    thinkingBudget: t.thinking.kind === "budget" ? t.thinking.tokens : null,
    temperature,
    callTimeoutMs,
    sendBack: "always",
  };
}

/** Run every target over the cases. */
export async function runOffline(targets: readonly Target[], cases: readonly EvalCase[], o: OfflineOptions): Promise<OfflineCell[]> {
  const out: OfflineCell[] = [];
  const temperature = o.temperature ?? DEFAULT_RUN_CONFIG.temperature;
  for (const t of targets) {
    const t0 = Date.now();
    const runs: RunResult[] = [];
    let up: Upstream | undefined;
    const reps = t.provider === "local" ? 1 : o.repeats; // local fillers are deterministic per run
    for (let r = 0; r < reps; r++) {
      const cfg = runConfigFor(t, o.callTimeoutMs, temperature, r);
      let caller: ModelCaller | undefined;
      if (t.provider !== "local") {
        up ??= o.upstream(t);
        const inner = new UpstreamCaller(up, { settings: { bench: t.id, repeat: r } });
        caller = o.cache ? new CachedCaller(inner, o.cache, { refresh: o.refresh }) : inner;
      }
      o.log(`offline ${t.id} repeat ${r + 1}/${reps}: ${cases.length} case(s)`);
      runs.push(await runSuite(cases, cfg, { caller, agent: o.agent, concurrency: o.concurrency, log: o.log, now: o.now }));
    }
    out.push({
      target: t,
      runs,
      thinkingApplied: up ? thinkingApplied(up) : "-",
      thinkingRequested: thinkingRequested(t),
      wallMs: Date.now() - t0,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-case outcomes
// ---------------------------------------------------------------------------

/** Did the call fail for time (client budget or upstream deadline)? */
export const isTimeout = (r: CaseResult, budgetMs: number): boolean =>
  (!!r.error && /timeout|timed out|deadline|abort/i.test(r.error)) || (!r.error && r.latencyMs > budgetMs);

/**
 * Delivered: this request would have put a verified ghost on screen in the
 * app: the answer arrived within the call budget, acted, and passed the
 * validator, rules and playtest agent on the first try. The share of ALL
 * requests (declines and errors count as not delivered).
 */
export const delivered = (r: CaseResult, budgetMs: number): boolean =>
  !r.skipped && !r.error && r.act === true && r.firstTryOk === true && r.latencyMs <= budgetMs;

/** Delivered after one send-back, ignoring the budget (quality ceiling). */
export const playableEventually = (r: CaseResult): boolean => r.act === true && (r.firstTryOk === true || r.sendBackOk === true);

/** Normalised failure reason for grouping: numbers and coordinates stripped. */
export function failureKey(r: CaseResult): string {
  if (r.error) return /timeout|timed out|deadline|abort/i.test(r.error) ? "call: timed out" : `call: ${r.error.replace(/\d+/g, "#").slice(0, 70)}`;
  if (!r.schemaOk) return "schema: answer did not parse";
  if (r.act === false) return "declined";
  if (r.firstTryOk !== false) return "";
  const why = (r.firstReason ?? "")
    .replace(/\(?-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\)?/g, "(x,y)")
    .replace(/\d+(\.\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  return `${r.firstStage ?? "?"}: ${why.slice(0, 80) || "(no reason)"}`;
}

// ---------------------------------------------------------------------------
// Cell metrics
// ---------------------------------------------------------------------------

export interface CellMetrics {
  id: string;
  label: string;
  provider: string;
  model: string;
  thinking: string;
  repeats: number;
  cases: number;
  calls: number;
  /** Share of calls that errored (any reason). */
  errorRate: Interval;
  timeoutRate: Interval;
  schemaOk: Interval;
  actRate: Interval;
  /** First-try verified, of acting answers (the suite's headline). */
  playFirstTry: Interval;
  /** Verified after at most one send-back, of acting answers. */
  playAfterSendBack: Interval;
  /** Share of ALL requests that become a shown, verified ghost in the app (in budget, first try). */
  delivered: Interval;
  expectMet: Interval;
  coordAccuracy: Interval;
  latency: { p50: Interval; p90: number; p99: number; mean: number; withinBudget: Interval; samples: number[] };
  tokens: { prompt: number; output: number; thinking: number };
  calibrationAuc: number;
  meanConfidence: number;
  distinctTagsPerSession: number;
  varietyViolations: number;
  stages: Record<string, number>;
  /** What happened to every call (counts over all repeats). */
  outcomes: Record<OutcomeKey, number>;
  failures: { key: string; n: number; share: number; example: string }[];
  byFamily: Record<string, Interval & { n: number }>;
  /** Same delivered verdict in every repeat (only with repeats >= 2). */
  stability?: Interval & { n: number };
  thinkingApplied: string;
  thinkingRequested: string;
  thinkingMismatch: boolean;
  wallMs: number;
}

const BOOT = { iters: 2000, seed: 20261201 };

export const OUTCOMES = ["delivered", "slow", "verify", "declined", "schema", "error"] as const;
export type OutcomeKey = (typeof OUTCOMES)[number];

/** Where one call ended: shown, verified but too slow, failed verification, declined, unparseable, or failed. */
export function outcomeOf(r: CaseResult, budgetMs: number): OutcomeKey {
  if (r.error) return "error";
  if (r.act === null) return "schema";
  if (r.act === false) return "declined";
  if (r.firstTryOk === true) return r.latencyMs <= budgetMs ? "delivered" : "slow";
  return "verify";
}

/** A rate over cases: Wilson for one repeat, a case-clustered bootstrap for more. */
function rate(perCase: readonly (readonly (boolean | undefined)[])[]): Interval {
  const rows = perCase.map((reps) => reps.filter((x): x is boolean => x !== undefined)).filter((r) => r.length);
  if (!rows.length) return { est: NaN, lo: NaN, hi: NaN };
  if (rows.every((r) => r.length === 1)) {
    const k = rows.filter((r) => r[0]).length;
    return wilson(k, rows.length);
  }
  const means = rows.map((r) => r.filter(Boolean).length / r.length);
  return bootstrap(means, mean, BOOT);
}

/** Case id -> its result in each repeat (undefined where skipped). */
export function byCase(runs: readonly RunResult[]): Map<string, (CaseResult | undefined)[]> {
  const m = new Map<string, (CaseResult | undefined)[]>();
  runs.forEach((run, r) => {
    for (const c of run.cases) {
      if (!m.has(c.id)) m.set(c.id, new Array(runs.length).fill(undefined));
      m.get(c.id)![r] = c.skipped ? undefined : c;
    }
  });
  return m;
}

export function cellMetrics(cell: OfflineCell, budgetMs: number): CellMetrics {
  const per = [...byCase(cell.runs).values()];
  const all = per.flat().filter((x): x is CaseResult => !!x);
  const called = all.filter((r) => !r.error);
  const acting = called.filter((r) => r.act === true);
  const on = <T,>(f: (r: CaseResult) => T | undefined) => per.map((reps) => reps.map((r) => (r ? f(r) : undefined)));
  const lat = called.map((r) => r.latencyMs);

  const fails = new Map<string, { n: number; example: string }>();
  for (const r of all) {
    const k = failureKey(r);
    if (!k || k === "declined") continue;
    const e = fails.get(k) ?? { n: 0, example: r.id };
    e.n++;
    fails.set(k, e);
  }
  const outcomes = Object.fromEntries(OUTCOMES.map((k) => [k, 0])) as Record<OutcomeKey, number>;
  for (const r of all) outcomes[outcomeOf(r, budgetMs)]++;
  const stages: Record<string, number> = {};
  for (const r of acting) if (r.firstStage) stages[r.firstStage] = (stages[r.firstStage] ?? 0) + 1;

  const families = new Map<string, (CaseResult | undefined)[][]>();
  for (const reps of per) {
    const fam = reps.find(Boolean)?.family ?? (reps.find(Boolean)?.mode === "patrol" ? "patrol" : "recorded");
    if (!families.has(fam)) families.set(fam, []);
    families.get(fam)!.push(reps);
  }
  const byFamily: CellMetrics["byFamily"] = {};
  for (const [fam, rows] of families)
    byFamily[fam] = { ...rate(rows.map((reps) => reps.map((r) => (r ? delivered(r, budgetMs) : undefined)))), n: rows.length };

  const t = cell.target;
  const th = t.thinking;
  const out: CellMetrics = {
    id: t.id,
    label: t.label,
    provider: t.provider,
    model: t.model,
    thinking: th.kind === "budget" ? (th.tokens <= 0 ? "off" : String(th.tokens)) : th.kind === "effort" ? th.effort : th.kind === "default" ? "default" : "-",
    repeats: cell.runs.length,
    cases: per.length,
    calls: all.length,
    errorRate: rate(on((r) => !!r.error)),
    timeoutRate: rate(on((r) => isTimeout(r, budgetMs))),
    schemaOk: rate(on((r) => (r.error ? undefined : r.schemaOk))),
    actRate: rate(on((r) => (r.error ? undefined : r.act === true))),
    playFirstTry: rate(on((r) => (r.act === true && !r.error ? r.firstTryOk === true : undefined))),
    playAfterSendBack: rate(on((r) => (r.act === true && !r.error ? playableEventually(r) : undefined))),
    delivered: rate(on((r) => delivered(r, budgetMs))),
    expectMet: rate(on((r) => (r.error ? undefined : r.expectMet))),
    coordAccuracy: rate(on((r) => (r.act === true && !r.error ? !!r.coord?.accurate : undefined))),
    latency: {
      p50: bootstrap(lat, (s) => quantile(s, 0.5), BOOT),
      p90: quantile(lat, 0.9),
      p99: quantile(lat, 0.99),
      mean: mean(lat),
      withinBudget: rate(on((r) => (r.error ? undefined : r.latencyMs <= budgetMs))),
      samples: lat,
    },
    tokens: {
      prompt: mean(called.filter((r) => r.promptTokens).map((r) => r.promptTokens!)),
      output: mean(called.filter((r) => r.outputTokens).map((r) => r.outputTokens!)),
      thinking: mean(called.map((r) => r.thinkingTokens ?? 0)),
    },
    calibrationAuc: mean(cell.runs.map((r) => r.summary.calibration.auc).filter(Number.isFinite)),
    meanConfidence: mean(cell.runs.map((r) => r.summary.meanConfidence).filter(Number.isFinite)),
    distinctTagsPerSession: mean(cell.runs.map((r) => r.summary.variety.distinctPerSession)),
    varietyViolations: mean(cell.runs.map((r) => r.summary.variety.violations)),
    stages,
    outcomes,
    failures: [...fails]
      .map(([key, v]) => ({ key, n: v.n, share: v.n / Math.max(1, all.length), example: v.example }))
      .sort((a, b) => b.n - a.n),
    byFamily,
    thinkingApplied: cell.thinkingApplied,
    thinkingRequested: cell.thinkingRequested,
    thinkingMismatch: cell.thinkingApplied !== "-" && cell.thinkingApplied !== cell.thinkingRequested,
    wallMs: cell.wallMs,
  };
  if (cell.runs.length >= 2) {
    const st = stability(on((r) => delivered(r, budgetMs)));
    out.stability = { est: st.est, lo: st.lo, hi: st.hi, n: st.n };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comparisons against a baseline cell
// ---------------------------------------------------------------------------

export interface Comparison {
  id: string;
  baseline: string;
  /** Paired cases (scored by both, first repeat). */
  n: number;
  deliveredDiff: Interval;
  mcnemar: McNemar;
  /** Holm-adjusted McNemar p over every comparison in the report. */
  pAdj: number;
  latency: MannWhitney;
  p50Ratio: number;
}

/** Paired comparison of every cell against the baseline on the first repeat. */
export function compareToBaseline(cells: readonly OfflineCell[], baselineId: string, budgetMs: number): Comparison[] {
  const base = cells.find((c) => c.target.id === baselineId);
  if (!base?.runs.length) return [];
  const baseCases = new Map(base.runs[0].cases.filter((c) => !c.skipped).map((c) => [c.id, c]));
  const baseLat = base.runs.flatMap((r) => r.cases.filter((c) => !c.skipped && !c.error).map((c) => c.latencyMs));
  const out: Comparison[] = [];
  for (const cell of cells) {
    if (cell === base || !cell.runs.length) continue;
    const pairs = cell.runs[0].cases.filter((c) => !c.skipped && baseCases.has(c.id)).map((c) => [baseCases.get(c.id)!, c] as const);
    const a = pairs.map(([x]) => delivered(x, budgetMs));
    const b = pairs.map(([, y]) => delivered(y, budgetMs));
    const lat = cell.runs.flatMap((r) => r.cases.filter((c) => !c.skipped && !c.error).map((c) => c.latencyMs));
    out.push({
      id: cell.target.id,
      baseline: baselineId,
      n: pairs.length,
      deliveredDiff: pairs.length ? pairedDiff(a, b, BOOT) : { est: NaN, lo: NaN, hi: NaN },
      mcnemar: mcnemar(a, b),
      pAdj: NaN,
      latency: mannWhitney(lat, baseLat),
      p50Ratio: quantile(lat, 0.5) / quantile(baseLat, 0.5),
    });
  }
  const adj = holm(out.map((c) => c.mcnemar.p));
  out.forEach((c, i) => (c.pAdj = adj[i]));
  return out;
}

export const DEFAULT_BUDGET_MS = DEFAULT_CONFIG.callTimeoutMs;
