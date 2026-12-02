/**
 * The benchmark's result file and its automatic findings: what is going well,
 * what is not, and what to keep in mind, as short sentences with the numbers
 * behind them. Thresholds are written out below so a reader can argue with them.
 */
import type { DesignerOptions, E2EMetrics } from "./e2e";
import type { CellMetrics, Comparison } from "./offline";
import type { PerfResult } from "./perf";

export interface ThinkingEffect extends Comparison {
  model: string;
  from: string;
  to: string;
}

export interface SessionSummary {
  target: string;
  level: string;
  durationMs: number;
  work: number;
  saved: number;
  corrections: number;
  ghosts: number;
  accepted: number;
  calls: number;
  error?: string;
}

export interface BenchResult {
  name: string;
  startedAt: string;
  finishedAt: string;
  commit?: string;
  promptVersion: string;
  machine: { platform: string; cpus: number; node: string };
  settings: {
    models: string[];
    thinking: string[];
    repeats: number;
    cases: number;
    caseSources: string;
    budgetMs: number;
    temperature: number;
    baseline?: string;
    designer?: DesignerOptions;
    e2eLevels?: string[];
  };
  skipped: { spec: string; why: string }[];
  offline: CellMetrics[];
  comparisons: Comparison[];
  thinkingEffects: ThinkingEffect[];
  e2e?: E2EMetrics[];
  e2eSessions?: SessionSummary[];
  perf?: PerfResult;
  findings: Findings;
}

export interface Finding {
  title: string;
  detail: string;
}

export interface Findings {
  good: Finding[];
  bad: Finding[];
  notes: Finding[];
}

/** Where the lines are drawn. */
export const THRESHOLDS = {
  /** Call errors (incl. timeouts) above this are a problem. */
  errorRate: 0.1,
  /** Answers inside the app's call budget below this are a problem. */
  withinBudget: 0.9,
  schemaGood: 0.99,
  schemaBad: 0.95,
  /** Stated-confidence AUC: below = not informative; at or above = useful. */
  aucBad: 0.6,
  aucGood: 0.7,
  /** First-try playability of acting answers. */
  playGood: 0.8,
  playBad: 0.6,
  /** Significance level after Holm correction. */
  alpha: 0.05,
  /** Repeat stability below this is worth a note. */
  stability: 0.8,
  /** End to end: superseded calls above this share are waste. */
  superseded: 0.5,
};

const pct = (v: number, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : "n/a");
const ci = (i: { est: number; lo: number; hi: number }) => (Number.isFinite(i.lo) ? `${pct(i.est)} (95% CI ${pct(i.lo)}–${pct(i.hi)})` : pct(i.est));
const secs = (ms: number) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "n/a");
const pv = (p: number) => (!Number.isFinite(p) ? "n/a" : p < 0.001 ? "p < 0.001" : `p = ${p.toFixed(3)}`);
const isLlm = (c: CellMetrics) => c.provider !== "local";

export function computeFindings(r: Omit<BenchResult, "findings">): Findings {
  const good: Finding[] = [];
  const bad: Finding[] = [];
  const notes: Finding[] = [];
  const T = THRESHOLDS;
  const llm = r.offline.filter(isLlm);
  const ranked = [...llm].filter((c) => Number.isFinite(c.delivered.est)).sort((a, b) => b.delivered.est - a.delivered.est);

  if (ranked.length) {
    const best = ranked[0];
    good.push({
      title: `Best configuration: ${best.label}`,
      detail: `Delivers a verified ghost within the ${secs(r.settings.budgetMs)} budget for ${ci(best.delivered)} of requests, with ${pct(best.playFirstTry.est)} of its suggestions playable on the first try and a median call of ${secs(best.latency.p50.est)}.`,
    });
    const fastest = [...ranked].sort((a, b) => a.latency.p50.est - b.latency.p50.est)[0];
    if (fastest !== best)
      notes.push({
        title: `Fastest: ${fastest.label}`,
        detail: `Median call ${secs(fastest.latency.p50.est)} against ${secs(best.latency.p50.est)} for the best cell, delivering ${pct(fastest.delivered.est)} against ${pct(best.delivered.est)}.`,
      });
    if (ranked.length > 1) {
      const worst = ranked[ranked.length - 1];
      notes.push({ title: `Spread across configurations`, detail: `Delivered rate runs from ${pct(worst.delivered.est)} (${worst.label}) to ${pct(best.delivered.est)} (${best.label}).` });
    }
  }

  // Against the rule-based filler.
  const algo = r.offline.find((c) => c.model === "algo");
  if (algo && ranked.length) {
    const cmp = r.comparisons.find((c) => c.baseline === algo.id && c.id === ranked[0].id);
    const d = ranked[0].delivered.est - algo.delivered.est;
    const detail = `Delivered ${pct(ranked[0].delivered.est)} (${ranked[0].label}) against ${pct(algo.delivered.est)} for algo${cmp ? ` (paired McNemar ${pv(cmp.pAdj)} after Holm correction)` : ""}.`;
    if (cmp && cmp.pAdj < T.alpha) (d > 0 ? good : bad).push({ title: d > 0 ? "The best model beats the rule-based filler" : "The rule-based filler beats every model", detail });
    else
      bad.push({
        title: "No model is clearly better than the rule-based filler",
        detail: `${detail} On these offline cases the difference is within noise; the models' advantage has to show elsewhere (variety, harder situations, end to end).`,
      });
    const worse = r.comparisons.filter((c) => c.baseline === algo.id && c.pAdj < T.alpha && c.deliveredDiff.est < 0);
    if (worse.length) notes.push({ title: `${worse.length} configuration(s) are significantly worse than the rule-based filler`, detail: worse.map((c) => `${c.id} (${(c.deliveredDiff.est * 100).toFixed(0)} pt, ${pv(c.pAdj)})`).join("; ") + "." });
  }

  // Thinking.
  const byModel = new Map<string, ThinkingEffect[]>();
  for (const e of r.thinkingEffects) byModel.set(e.model, [...(byModel.get(e.model) ?? []), e]);
  for (const [model, effects] of byModel) {
    const sig = effects.filter((e) => e.pAdj < T.alpha);
    const parts = effects.map((e) => `${e.to}: ${e.deliveredDiff.est >= 0 ? "+" : ""}${(e.deliveredDiff.est * 100).toFixed(0)} pt, ${e.p50Ratio.toFixed(1)}× median latency (${pv(e.pAdj)})`);
    const helps = sig.filter((e) => e.deliveredDiff.est > 0);
    const hurts = sig.filter((e) => e.deliveredDiff.est < 0);
    const f = { title: `Thinking on ${model} (vs ${effects[0].from})`, detail: parts.join("; ") + "." };
    if (helps.length && !hurts.length) good.push(f);
    else if (hurts.length) bad.push(f);
    else notes.push({ ...f, detail: f.detail + " No difference in delivered rate is significant at this sample size." });
  }

  const models = new Map<string, CellMetrics[]>();
  for (const c of llm) models.set(`${c.provider}:${c.model}`, [...(models.get(`${c.provider}:${c.model}`) ?? []), c]);
  for (const [, g] of models) {
    const off = g.find((c) => c.thinking === "off");
    const budgets = g.filter((c) => /^\d+$/.test(c.thinking) && Number(c.thinking) > 0);
    if (off && budgets.length && off.tokens.thinking > 0 && budgets.every((c) => c.tokens.thinking < 1.5 * off.tokens.thinking))
      notes.push({
        title: `${off.label.replace(/ · think off$/, "")}: the thinking budget changes nothing`,
        detail: `It reasons about ${Math.round(off.tokens.thinking)} tokens per call even at "off" and ${budgets.map((c) => `${Math.round(c.tokens.thinking)} at ${c.thinking}`).join(", ")}; the provider does not honour the setting, so its thinking cells are repeats of one configuration.`,
      });
  }

  for (const c of llm) {
    if (c.errorRate.est > T.errorRate)
      bad.push({ title: `${c.label}: ${pct(c.errorRate.est)} of calls fail`, detail: `${pct(c.timeoutRate.est)} time out. Top failure: ${c.failures[0]?.key ?? "n/a"}.` });
    else if (c.latency.withinBudget.est < T.withinBudget)
      bad.push({ title: `${c.label}: too slow for the app`, detail: `Only ${pct(c.latency.withinBudget.est)} of answers arrive inside the ${secs(r.settings.budgetMs)} call budget (p90 ${secs(c.latency.p90)}).` });
    if (c.thinkingMismatch)
      bad.push({ title: `${c.label}: thinking setting was not applied`, detail: `Asked for ${c.thinkingRequested}; the provider rejected it, so the cell ran with ${c.thinkingApplied}. Read this cell as that setting.` });
    if (/^\d+$/.test(c.thinking) && Number(c.thinking) > 0 && c.tokens.thinking > 1.5 * Number(c.thinking))
      notes.push({ title: `${c.label}: budget not enforced`, detail: `Asked for at most ${c.thinking} thinking tokens; the provider reported ${Math.round(c.tokens.thinking)} per call on average.` });
    if (!c.thinkingMismatch && /^\d+$/.test(c.thinking) && Number(c.thinking) > 0 && !(c.tokens.thinking > 0))
      notes.push({ title: `${c.label}: no thinking tokens reported`, detail: `The budget was sent (${c.thinkingApplied}) but the provider reported no reasoning tokens, so the model may not have thought at all; compare its latency with the same model at "off".` });
    if (c.schemaOk.est < T.schemaBad) bad.push({ title: `${c.label}: malformed answers`, detail: `${pct(1 - c.schemaOk.est)} of answers fail the JSON schema.` });
  }
  if (llm.length && llm.every((c) => c.schemaOk.est >= T.schemaGood))
    good.push({ title: "Answers are well formed", detail: `Every model configuration returns schema-valid JSON on at least ${pct(T.schemaGood)} of calls.` });

  // Playability.
  const goodPlay = llm.filter((c) => c.playFirstTry.est >= T.playGood);
  const badPlay = llm.filter((c) => c.playFirstTry.est < T.playBad);
  if (goodPlay.length) good.push({ title: "Suggestions are usually playable", detail: `${goodPlay.map((c) => `${c.label} ${pct(c.playFirstTry.est)}`).join(", ")} of acting answers pass the validator, rules and physics playtest on the first try.` });
  if (badPlay.length) bad.push({ title: "Many suggestions fail verification", detail: `${badPlay.map((c) => `${c.label} ${pct(c.playFirstTry.est)}`).join(", ")} first-try playability.` });
  const sb = llm.filter((c) => c.playAfterSendBack.est - c.playFirstTry.est >= 0.05);
  if (sb.length) good.push({ title: "The send-back recovers answers", detail: sb.map((c) => `${c.label}: ${pct(c.playFirstTry.est)} → ${pct(c.playAfterSendBack.est)}`).join("; ") + "." });

  // Failure reasons pooled over model cells.
  const pooled = new Map<string, number>();
  let calls = 0;
  for (const c of llm) {
    calls += c.calls;
    for (const f of c.failures) pooled.set(f.key, (pooled.get(f.key) ?? 0) + f.n);
  }
  const top = [...pooled].sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (top.length && calls)
    bad.push({ title: "Most common reasons a model answer is not shown", detail: top.map(([k, n]) => `“${k}” (${pct(n / calls, 1)} of calls)`).join("; ") + "." });

  // Calibration.
  const aucs = llm.map((c) => c.calibrationAuc).filter(Number.isFinite);
  if (aucs.length) {
    const m = aucs.reduce((a, b) => a + b, 0) / aucs.length;
    if (m < T.aucBad) bad.push({ title: "Stated confidence does not predict playability", detail: `Mean AUC ${m.toFixed(2)} across configurations (0.5 = chance). The app's confidence thresholds are acting on noise.` });
    else if (m >= T.aucGood) good.push({ title: "Stated confidence is informative", detail: `Mean AUC ${m.toFixed(2)} across configurations.` });
  }

  // Families.
  const fam = new Map<string, { s: number; n: number }>();
  for (const c of llm)
    for (const [f, v] of Object.entries(c.byFamily)) {
      if (!Number.isFinite(v.est)) continue;
      const e = fam.get(f) ?? { s: 0, n: 0 };
      e.s += v.est * v.n;
      e.n += v.n;
      fam.set(f, e);
    }
  const famRank = [...fam].filter(([, v]) => v.n).map(([f, v]) => [f, v.s / v.n] as const).sort((a, b) => b[1] - a[1]);
  if (famRank.length >= 2) {
    good.push({ title: `Strongest situation: ${famRank[0][0]}`, detail: `${pct(famRank[0][1])} delivered on average across model configurations.` });
    const w = famRank[famRank.length - 1];
    bad.push({ title: `Weakest situation: ${w[0]}`, detail: `${pct(w[1])} delivered on average across model configurations.` });
  }

  // Variety and stability.
  const viol = llm.filter((c) => c.varietyViolations > 0);
  if (viol.length) notes.push({ title: "Repetition", detail: `${viol.length} of ${llm.length} configurations repeat a pattern tag three times running in some fixture family (expected on the seed set, whose families are near-duplicates).` });
  const unstable = llm.filter((c) => c.stability && c.stability.est < T.stability);
  if (unstable.length) notes.push({ title: "Answers change between runs", detail: unstable.map((c) => `${c.label}: same verdict in all repeats on ${pct(c.stability!.est)} of cases`).join("; ") + "." });

  // End to end.
  const e2e = (r.e2e ?? []).filter((m) => m.sessions > 0);
  if (e2e.length) {
    const best = [...e2e].sort((a, b) => b.netShare.est - a.netShare.est)[0];
    (best.netShare.est > 0 ? good : bad).push({
      title: `End to end: ${best.label} saves the most work`,
      detail: `Accepted ghosts placed ${ci(best.savedShare)} of the cells the simulated designer needed (net ${pct(best.netShare.est)} after ${best.correctionsPerSession.toFixed(1)} corrections per session), with ${best.ghostsPerMinute.toFixed(1)} ghosts a minute, ${pct(best.acceptRate.est)} accepted, first ghost after ${best.firstGhostS.toFixed(1)} s.`,
    });
    for (const m of e2e) {
      if (m.supersededShare > T.superseded) notes.push({ title: `${m.label}: most calls are thrown away`, detail: `${pct(m.supersededShare)} of calls were superseded (${pct(m.staleShare)} stale), ${m.callsPerShownGhost.toFixed(1)} answered calls per shown ghost.` });
      if (m.errorShare > T.errorRate) bad.push({ title: `${m.label}: calls fail end to end`, detail: `${pct(m.errorShare)} of loop calls errored.` });
      const errored = (r.e2eSessions ?? []).filter((x) => x.target === m.id && x.error).length;
      const differ = m.badSessions - errored;
      if (errored) bad.push({ title: `${m.label}: ${errored} session(s) errored`, detail: "See the session table." });
      if (differ > 0)
        notes.push({ title: `${m.label}: ghosts edited columns already drawn`, detail: `In ${differ} session(s) the designer accepted a ghost that changed columns it had already finished, and the level ended differing from the reference there.` });
    }
  }

  // Components.
  if (r.perf) {
    const beat = r.perf.levels;
    if (beat.length) {
      const ok = beat.filter((l) => l.beatable).length;
      (ok === beat.length ? good : bad).push({ title: `Playtest agent beats ${ok} of ${beat.length} reference levels`, detail: `Median ${Math.round(median(beat.map((l) => l.ms)))} ms per whole level${ok < beat.length ? `; not beaten: ${beat.filter((l) => !l.beatable).map((l) => l.name).join(", ")}` : ""}.` });
    }
    const local = r.perf.stages.filter((s) => s.stage !== "level beat");
    if (local.length) {
      const slow = [...local].sort((a, b) => b.p50 - a.p50)[0];
      notes.push({ title: `Slowest non-model stage: ${slow.stage}`, detail: `p50 ${slow.p50.toFixed(1)} ms, p95 ${slow.p95.toFixed(1)} ms. Every local stage together is far below a model call.` });
    }
  }

  for (const s of r.skipped) notes.push({ title: `Skipped ${s.spec}`, detail: s.why });
  return { good, bad, notes };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
}
