/**
 * Benchmark report renderers.
 *
 *  - benchMarkdown: eval/reports/bench-<name>.md (committed, diffable)
 *  - benchHtml: eval/reports/bench-<name>.html, one self-contained page with
 *    inline SVG charts (light and dark), meant for presenting. Every number
 *    on it comes from the result JSON written next to it.
 */
import { thinkingRank, parseThinking } from "./targets";
import type { BenchResult, Finding } from "./findings";
import { OUTCOMES, type CellMetrics, type OutcomeKey } from "./offline";
import { pareto, quantile } from "./stats";

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pct = (v: number, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : "n/a");
const ci = (i: { est: number; lo: number; hi: number }, d = 0) => (Number.isFinite(i.lo) ? `${pct(i.est, d)} [${pct(i.lo, d)}, ${pct(i.hi, d)}]` : pct(i.est, d));
const secs = (ms: number, d = 1) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(d)} s` : "n/a");
const ms1 = (v: number) => (!Number.isFinite(v) ? "n/a" : v < 1 ? `${v.toFixed(2)} ms` : v < 100 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
const tok = (v: number) => (Number.isFinite(v) && v > 0 ? Math.round(v).toLocaleString("en-US") : "–");
const pv = (p: number) => (!Number.isFinite(p) ? "n/a" : p < 0.001 ? "<0.001" : p.toFixed(3));
const md = (s: string) => s.replace(/\|/g, "\\|");

/** "bayleaf:openrouter:z-ai/glm-5.3-flash" -> "glm-5.3-flash (bayleaf)"; Gemini ids stay bare. */
export function modelName(provider: string, model: string): string {
  const short = model.split(/[/:]/).pop() ?? model;
  return provider === "gemini" || provider === "local" ? short : `${short} (${provider})`;
}

function sortCells(cells: readonly CellMetrics[]): CellMetrics[] {
  return [...cells].sort((a, b) => b.delivered.est - a.delivered.est || a.latency.p50.est - b.latency.p50.est);
}

const OUTCOME_LABELS: Record<OutcomeKey, string> = {
  delivered: "Shown (verified, in budget)",
  slow: "Verified but over budget",
  verify: "Failed verification",
  declined: "Model declined",
  schema: "Malformed answer",
  error: "Call failed / timed out",
};

/** Outcome of every call, as shares that add up to 1. */
export function outcomeShares(c: CellMetrics): { key: OutcomeKey; label: string; share: number }[] {
  const total = Math.max(1, OUTCOMES.reduce((a, k) => a + c.outcomes[k], 0));
  return OUTCOMES.map((k) => ({ key: k, label: OUTCOME_LABELS[k], share: c.outcomes[k] / total }));
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const mdFindings = (title: string, fs: readonly Finding[]) => (fs.length ? [`### ${title}`, "", ...fs.map((f) => `- **${md(f.title)}.** ${md(f.detail)}`), ""] : []);

export function benchMarkdown(r: BenchResult): string {
  const o: string[] = [];
  const s = r.settings;
  o.push(`# Pewter Ghost benchmark: ${r.name}`, "");
  o.push(
    `Run ${r.startedAt} to ${r.finishedAt}${r.commit ? ` at commit \`${r.commit}\`` : ""}, prompt \`${r.promptVersion}\`, ${r.machine.platform}, ${r.machine.cpus} CPUs, Node ${r.machine.node}.`,
    `${s.cases} eval cases (${s.caseSources}), ${s.repeats} repeat(s) per model configuration, temperature ${s.temperature}, app call budget ${secs(s.budgetMs, 0)}.`,
    "",
  );
  o.push("## Findings", "", ...mdFindings("Going well", r.findings.good), ...mdFindings("Not going well", r.findings.bad), ...mdFindings("Notes", r.findings.notes));

  o.push("## Leaderboard (offline suite)", "");
  o.push("Delivered = share of all requests that would put a verified ghost on screen: the answer arrived inside the call budget, acted, and passed validator, rules and the physics playtest on the first try. Brackets are 95% intervals.", "");
  o.push("| configuration | delivered | play first try | after send-back | schema ok | acted | p50 latency | p90 | in budget | errors | prompt / output / thinking tokens | conf. AUC |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const c of sortCells(r.offline))
    o.push(
      `| ${md(c.label)}${c.thinkingMismatch ? " ⚠" : ""} | ${ci(c.delivered)} | ${ci(c.playFirstTry)} | ${pct(c.playAfterSendBack.est)} | ${pct(c.schemaOk.est)} | ${pct(c.actRate.est)} | ${secs(c.latency.p50.est, 2)} | ${secs(c.latency.p90, 2)} | ${pct(c.latency.withinBudget.est)} | ${pct(c.errorRate.est)} | ${tok(c.tokens.prompt)} / ${tok(c.tokens.output)} / ${tok(c.tokens.thinking)} | ${Number.isFinite(c.calibrationAuc) ? c.calibrationAuc.toFixed(2) : "n/a"} |`,
    );
  o.push("");

  if (r.comparisons.length) {
    o.push(`## Paired comparisons against \`${r.settings.baseline}\``, "", "Same cases, first repeat. McNemar exact test on delivered, Holm-corrected; latency by Mann-Whitney U.", "");
    o.push("| configuration | n | delivered diff [95% CI] | only baseline / only this | McNemar p (Holm) | median latency ratio | latency p |", "|---|---|---|---|---|---|---|");
    for (const c of r.comparisons)
      o.push(`| ${md(c.id)} | ${c.n} | ${(c.deliveredDiff.est * 100).toFixed(1)} pt [${(c.deliveredDiff.lo * 100).toFixed(1)}, ${(c.deliveredDiff.hi * 100).toFixed(1)}] | ${c.mcnemar.b} / ${c.mcnemar.c} | ${pv(c.pAdj)} | ${c.p50Ratio.toFixed(2)}× | ${pv(c.latency.p)} |`);
    o.push("");
  }
  if (r.thinkingEffects.length) {
    o.push("## Thinking budget effects (within each model)", "", "| model | from → to | delivered diff [95% CI] | McNemar p (Holm) | median latency ratio |", "|---|---|---|---|---|");
    for (const e of r.thinkingEffects)
      o.push(`| ${md(e.model)} | ${e.from} → ${e.to} | ${(e.deliveredDiff.est * 100).toFixed(1)} pt [${(e.deliveredDiff.lo * 100).toFixed(1)}, ${(e.deliveredDiff.hi * 100).toFixed(1)}] | ${pv(e.pAdj)} | ${e.p50Ratio.toFixed(2)}× |`);
    o.push("");
  }

  o.push("## Where answers go", "", "| configuration | shown | over budget | failed verification | declined | malformed | call failed |", "|---|---|---|---|---|---|---|");
  for (const c of sortCells(r.offline)) o.push(`| ${md(c.label)} | ${outcomeShares(c).map((x) => pct(x.share)).join(" | ")} |`);
  o.push("");
  o.push("### Top failure reasons per configuration", "");
  for (const c of sortCells(r.offline)) {
    if (!c.failures.length) continue;
    o.push(`- **${md(c.label)}**: ${c.failures.slice(0, 4).map((f) => `${md(f.key)} (${f.n}, e.g. \`${f.example}\`)`).join("; ")}`);
  }
  o.push("");

  const fams = [...new Set(r.offline.flatMap((c) => Object.keys(c.byFamily)))].sort();
  if (fams.length) {
    o.push("## Delivered by situation", "", `| configuration | ${fams.join(" | ")} |`, `|---|${fams.map(() => "---").join("|")}|`);
    for (const c of sortCells(r.offline)) o.push(`| ${md(c.label)} | ${fams.map((f) => (c.byFamily[f] ? pct(c.byFamily[f].est) : "–")).join(" | ")} |`);
    o.push("");
  }

  if (r.e2e?.length) {
    o.push("## End to end (simulated designer)", "");
    const d = r.settings.designer;
    if (d) o.push(`Levels ${(r.settings.e2eLevels ?? []).join(", ")}; ${d.buildCols} columns each, a column every ${d.colMs} ms, a ${d.pauseMs} ms pause every ${d.burst} columns, ${d.reactMs} ms to judge a ghost, accept at ≥ ${pct(d.acceptAt)} agreement with the reference level.`, "");
    o.push("| configuration | sessions | work saved [95% CI] | net of corrections | ghosts / min | accepted | agreement (structural / exact) | first ghost | calls / min | superseded | stale | errors | call p50 / p90 |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const m of r.e2e)
      o.push(
        `| ${md(m.label)} | ${m.sessions} | ${ci(m.savedShare)} | ${pct(m.netShare.est)} | ${m.ghostsPerMinute.toFixed(1)} | ${pct(m.acceptRate.est)} | ${pct(m.structural.est)} / ${pct(m.exact)} | ${Number.isFinite(m.firstGhostS) ? `${m.firstGhostS.toFixed(1)} s` : "–"} | ${m.callsPerMinute.toFixed(1)} | ${pct(m.supersededShare)} | ${pct(m.staleShare)} | ${pct(m.errorShare)} | ${secs(m.callP50Ms)} / ${secs(m.callP90Ms)} |`,
      );
    o.push("");
    if (r.e2eSessions?.length) {
      o.push("| configuration | level | s | work | saved | corrections | ghosts | accepted | calls |", "|---|---|---|---|---|---|---|---|---|");
      for (const x of r.e2eSessions) o.push(`| ${md(x.target)} | ${x.level} | ${Math.round(x.durationMs / 1000)} | ${x.work} | ${x.saved} | ${x.corrections} | ${x.ghosts} | ${x.accepted} | ${x.calls}${x.error ? ` (error: ${md(x.error)})` : ""} |`);
      o.push("");
    }
  }

  if (r.perf) {
    o.push("## Component timings (this machine)", "", "| stage | what | n | p50 | p95 | max | per second | note |", "|---|---|---|---|---|---|---|---|");
    for (const t of r.perf.stages) o.push(`| ${t.stage} | ${t.what} | ${t.n} | ${ms1(t.p50)} | ${ms1(t.p95)} | ${ms1(t.max)} | ${Number.isFinite(t.perSecond) ? Math.round(t.perSecond).toLocaleString("en-US") : "–"} | ${t.note ?? ""} |`);
    o.push("");
  }
  o.push(...methodology(r).map((l) => l), "");
  return o.join("\n");
}

function methodology(r: BenchResult): string[] {
  return [
    "## Method and caveats",
    "",
    "- **Offline suite.** Each configuration answers the same eval cases through the proxy's own provider code (`proxy/src/provider.ts`), with the app's prompt. Every answer goes through the app's converter, reconciliation, validator, rule check and physics playtest agent, with one send-back carrying the failure reason. Model calls are cached by (prompt, model, thinking, repeat), so a rerun costs nothing.",
    "- **Delivered** counts declines, errors and answers slower than the app's call budget as failures, so it is the share of requests that would really show a ghost.",
    "- **Intervals.** Wilson 95% intervals for rates with one repeat; with several repeats, a bootstrap over cases of each case's mean (repeats of one case are not independent). Latency medians bootstrap over calls (2000 resamples, fixed seed).",
    "- **Tests.** Paired McNemar exact tests on delivered (first repeat), Holm-corrected over each family of comparisons; Mann-Whitney U for latency.",
    "- **End to end.** A deterministic simulated designer redraws part of each reference level in real time while the app's FillLoop, ghost manager, timing policy, patrol and verifier run unmodified; LLM calls go through the real LLMFiller and an in-process copy of the proxy's /fill handler. The reference level is one valid answer, so a sensible ghost that differs from it counts against the model: treat work-saved as a lower bound.",
    "- **Seed cases** are hand-built fixtures in families of near-duplicates; several resemble the prompt's few-shot examples. Recorded cases (`--recordings-too`) come from real sessions.",
    "- **Latency** depends on provider load at the time of the run and on the network; compare cells from the same run.",
    `- Thinking settings the provider rejected are flagged (⚠): the upstream drops a rejected field and carries on, so such a cell ran with the setting shown as applied.${r.offline.some((c) => c.thinkingMismatch) ? " This run has such cells." : ""}`,
  ];
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const SERIES = 8;

function svgWrap(w: number, h: number, body: string, label: string, minW = 560): string {
  return `<div class="chart-scroll"><svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}" style="min-width:${minW}px">${body}</svg></div>`;
}

const tip = (s: string) => ` data-tip="${esc(s)}"`;

/** Horizontal bars with 95% interval whiskers. */
function barsWithCi(rows: { label: string; v: { est: number; lo: number; hi: number }; note?: string; muted?: boolean }[], title: string, fmt: (v: number) => string): string {
  const W = 760;
  const L = 310;
  const R = 60;
  const rowH = 28;
  const H = 30 + rows.length * rowH + 24;
  const x = (v: number) => L + Math.max(0, Math.min(1, v)) * (W - L - R);
  let b = "";
  for (const t of [0, 0.25, 0.5, 0.75, 1]) b += `<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="20" y2="${H - 24}"/><text class="tick" x="${x(t)}" y="${H - 8}" text-anchor="middle">${pct(t)}</text>`;
  rows.forEach((r, i) => {
    const y = 26 + i * rowH;
    const v = Number.isFinite(r.v.est) ? r.v.est : 0;
    b += `<text class="rowlabel" x="${L - 10}" y="${y + 13}" text-anchor="end">${esc(r.label.length > 46 ? r.label.slice(0, 45) + "…" : r.label)}</text>`;
    b += `<g class="mark"${tip(`${r.label}: ${ci(r.v, 1)}${r.note ? ` · ${r.note}` : ""}`)}><rect class="hit" x="${L}" y="${y}" width="${W - L - R}" height="${rowH - 6}"/>`;
    b += `<rect class="${r.muted ? "bar muted" : "bar"}" x="${L}" y="${y + 3}" width="${Math.max(0, x(v) - L)}" height="${rowH - 12}" rx="3"/>`;
    if (Number.isFinite(r.v.lo)) b += `<line class="whisker" x1="${x(r.v.lo)}" x2="${x(r.v.hi)}" y1="${y + 11}" y2="${y + 11}"/><line class="whisker" x1="${x(r.v.lo)}" x2="${x(r.v.lo)}" y1="${y + 6}" y2="${y + 16}"/><line class="whisker" x1="${x(r.v.hi)}" x2="${x(r.v.hi)}" y1="${y + 6}" y2="${y + 16}"/>`;
    b += `<text class="value" x="${Math.max(x(v), Number.isFinite(r.v.hi) ? x(r.v.hi) : 0) + 8}" y="${y + 15}">${fmt(r.v.est)}</text></g>`;
  });
  return svgWrap(W, H, b, title);
}

/** Quality vs median latency scatter (log x), Pareto front joined. */
function scatter(cells: readonly CellMetrics[]): string {
  const pts = cells.filter((c) => Number.isFinite(c.delivered.est) && Number.isFinite(c.latency.p50.est) && c.latency.p50.est > 0);
  if (!pts.length) return "";
  const W = 760;
  const H = 380;
  const L = 56;
  const R = 24;
  const T = 16;
  const B = 44;
  const lo = Math.max(1, Math.min(...pts.map((p) => p.latency.p50.est)) / 1.6);
  const hi = Math.max(...pts.map((p) => p.latency.p50.est)) * 1.6;
  const lx = (v: number) => L + ((Math.log10(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (W - L - R);
  const ly = (v: number) => T + (1 - v) * (H - T - B);
  let b = "";
  for (const t of [0, 0.25, 0.5, 0.75, 1]) b += `<line class="grid" x1="${L}" x2="${W - R}" y1="${ly(t)}" y2="${ly(t)}"/><text class="tick" x="${L - 8}" y="${ly(t) + 4}" text-anchor="end">${pct(t)}</text>`;
  const decades: number[] = [];
  const mults = Math.log10(hi / lo) > 2.5 ? [1] : [1, 2, 5];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) for (const m of mults) decades.push(m * 10 ** e);
  for (const t of decades.filter((t) => t >= lo && t <= hi)) b += `<line class="grid" x1="${lx(t)}" x2="${lx(t)}" y1="${T}" y2="${H - B}"/><text class="tick" x="${lx(t)}" y="${H - B + 16}" text-anchor="middle">${t >= 1000 ? `${t / 1000} s` : `${t} ms`}</text>`;
  b += `<text class="axis-title" x="${(L + W - R) / 2}" y="${H - 6}" text-anchor="middle">median call latency (log scale) →</text>`;
  b += `<text class="axis-title" x="14" y="${(T + H - B) / 2}" text-anchor="middle" transform="rotate(-90 14 ${(T + H - B) / 2})">delivered ↑</text>`;
  const front = pareto(pts.map((p) => ({ quality: p.delivered.est, cost: p.latency.p50.est })))
    .map((i) => pts[i])
    .sort((a, b) => a.latency.p50.est - b.latency.p50.est);
  if (front.length > 1) b += `<polyline class="front" points="${front.map((p) => `${lx(p.latency.p50.est)},${ly(p.delivered.est)}`).join(" ")}"/>`;
  const frontIds = new Set(front.map((p) => p.id));
  const models = [...new Set(pts.filter((p) => p.provider !== "local").map((p) => `${p.provider}:${p.model}`))];
  const cls = (p: CellMetrics) => (p.provider === "local" ? "local" : `s${(models.indexOf(`${p.provider}:${p.model}`) % SERIES) + 1}`);
  pts.forEach((p) => {
    const cx = lx(p.latency.p50.est);
    const cy = ly(p.delivered.est);
    b += `<g class="mark"${tip(`${p.label}: delivered ${ci(p.delivered, 1)}, median ${secs(p.latency.p50.est, 2)}${frontIds.has(p.id) ? " · on the Pareto front" : ""}`)}><circle class="hit" cx="${cx}" cy="${cy}" r="14"/>`;
    if (Number.isFinite(p.delivered.lo)) b += `<line class="whisker" x1="${cx}" x2="${cx}" y1="${ly(p.delivered.hi)}" y2="${ly(p.delivered.lo)}"/>`;
    b += `<circle class="dot ${cls(p)}" cx="${cx}" cy="${cy}" r="${frontIds.has(p.id) ? 7 : 5.5}"/></g>`;
    if (frontIds.has(p.id) || pts.length <= 8) b += `<text class="dotlabel" x="${cx + 10}" y="${cy - 8}">${esc(p.provider === "local" ? p.model : `${p.model.split(/[/:]/).pop()} · ${p.thinking}`)}</text>`;
  });
  const legend =
    models
      .map((m, i) => {
        const [prov, ...rest] = m.split(":");
        return `<span class="key"><i class="sw s${(i % SERIES) + 1}"></i>${esc(modelName(prov, rest.join(":")))}</span>`;
      })
      .join("") + (pts.some((p) => p.provider === "local") ? `<span class="key"><i class="sw local"></i>no-model fillers (algo, markov)</span>` : "");
  return `<div class="legend">${legend}<span class="key"><i class="sw-line"></i>Pareto front</span></div>` + svgWrap(W, H, b, "Delivered rate against median latency");
}

/** Model rows x thinking columns heatmap. */
function heatmap(cells: readonly CellMetrics[], value: (c: CellMetrics) => number, fmt: (v: number) => string, title: string, higherBetter = true): string {
  const llm = cells.filter((c) => c.provider !== "local");
  const models = [...new Set(llm.map((c) => `${c.provider}:${c.model}`))];
  const levels = [...new Set(llm.map((c) => c.thinking))].sort((a, b) => thinkingRank(parseThinking(a)) - thinkingRank(parseThinking(b)));
  if (!models.length || levels.length < 1) return "";
  const vals = llm.map(value).filter(Number.isFinite);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const step = (v: number) => {
    if (!Number.isFinite(v)) return 0;
    const t = hi > lo ? (v - lo) / (hi - lo) : 1;
    return 1 + Math.round((higherBetter ? t : 1 - t) * 6);
  };
  let h = `<div class="table-scroll"><table class="heat"><caption>${esc(title)}</caption><thead><tr><th scope="col">model</th>${levels.map((l) => `<th scope="col">think ${esc(l)}</th>`).join("")}</tr></thead><tbody>`;
  for (const m of models) {
    const [prov, ...rest] = m.split(":");
    h += `<tr><th scope="row">${esc(modelName(prov, rest.join(":")))}</th>`;
    for (const l of levels) {
      const c = llm.find((x) => `${x.provider}:${x.model}` === m && x.thinking === l);
      const v = c ? value(c) : NaN;
      h += c ? `<td class="q${step(v)}"${tip(`${c.label}: ${fmt(v)}`)}>${fmt(v)}${c.thinkingMismatch ? " ⚠" : ""}</td>` : `<td class="empty">–</td>`;
    }
    h += "</tr>";
  }
  return h + "</tbody></table></div>";
}

/** 100% stacked bars of what happened to every call. */
function outcomeBars(cells: readonly CellMetrics[]): string {
  const W = 760;
  const L = 310;
  const R = 16;
  const rowH = 26;
  const rows = sortCells(cells);
  const H = 16 + rows.length * rowH + 22;
  let b = "";
  const keys = outcomeShares(rows[0]);
  rows.forEach((c, i) => {
    const y = 12 + i * rowH;
    b += `<text class="rowlabel" x="${L - 10}" y="${y + 13}" text-anchor="end">${esc(c.label.length > 46 ? c.label.slice(0, 45) + "…" : c.label)}</text>`;
    let x = L;
    outcomeShares(c).forEach((o, k) => {
      const w = o.share * (W - L - R);
      if (w > 0.5) b += `<rect class="seg s${k + 1}" x="${x}" y="${y + 2}" width="${Math.max(0, w - 2)}" height="${rowH - 10}"${tip(`${c.label} · ${o.label}: ${pct(o.share, 1)}`)}/>`;
      x += w;
    });
  });
  for (const t of [0, 0.5, 1]) b += `<text class="tick" x="${L + t * (W - L - R)}" y="${H - 4}" text-anchor="middle">${pct(t)}</text>`;
  const legend = keys.map((k, i) => `<span class="key"><i class="sw s${i + 1}"></i>${esc(k.label)}</span>`).join("");
  return `<div class="legend">${legend}</div>` + svgWrap(W, H, b, "What happened to every model call");
}

/** Latency box plots (p10, p25, p50, p75, p90) on a log axis. */
function latencyBoxes(cells: readonly CellMetrics[], budgetMs: number): string {
  const rows = sortCells(cells).filter((c) => c.latency.samples.length);
  if (!rows.length) return "";
  const W = 760;
  const L = 310;
  const R = 24;
  const rowH = 26;
  const H = 18 + rows.length * rowH + 30;
  const all = rows.flatMap((c) => c.latency.samples).filter((v) => v > 0);
  const lo = Math.max(1, Math.min(...all, budgetMs) / 1.5);
  const hi = Math.max(...all, budgetMs) * 1.2;
  const lx = (v: number) => L + ((Math.log10(Math.max(lo, v)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (W - L - R);
  let b = "";
  const mults = Math.log10(hi / lo) > 2.5 ? [1] : [1, 2, 5];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++)
    for (const m of mults) {
      const t = m * 10 ** e;
      if (t < lo || t > hi) continue;
      b += `<line class="grid" x1="${lx(t)}" x2="${lx(t)}" y1="10" y2="${H - 30}"/><text class="tick" x="${lx(t)}" y="${H - 14}" text-anchor="middle">${t >= 1000 ? `${t / 1000} s` : `${t} ms`}</text>`;
    }
  b += `<line class="budget" x1="${lx(budgetMs)}" x2="${lx(budgetMs)}" y1="6" y2="${H - 30}"/><text class="budget-label" x="${lx(budgetMs) - 4}" y="${H - 34}" text-anchor="end">call budget ${secs(budgetMs, 0)}</text>`;
  rows.forEach((c, i) => {
    const y = 14 + i * rowH;
    const s = c.latency.samples;
    const q = (p: number) => quantile(s, p);
    b += `<text class="rowlabel" x="${L - 10}" y="${y + 12}" text-anchor="end">${esc(c.label.length > 46 ? c.label.slice(0, 45) + "…" : c.label)}</text>`;
    b += `<g class="mark"${tip(`${c.label}: p10 ${secs(q(0.1), 2)} · p25 ${secs(q(0.25), 2)} · median ${secs(q(0.5), 2)} · p75 ${secs(q(0.75), 2)} · p90 ${secs(q(0.9), 2)} (${s.length} calls)`)}><rect class="hit" x="${L}" y="${y}" width="${W - L - R}" height="${rowH - 4}"/>`;
    b += `<line class="whisker" x1="${lx(q(0.1))}" x2="${lx(q(0.9))}" y1="${y + 8}" y2="${y + 8}"/>`;
    b += `<rect class="box" x="${lx(q(0.25))}" y="${y + 1}" width="${Math.max(2, lx(q(0.75)) - lx(q(0.25)))}" height="14" rx="3"/>`;
    b += `<line class="median" x1="${lx(q(0.5))}" x2="${lx(q(0.5))}" y1="${y - 1}" y2="${y + 17}"/></g>`;
  });
  return svgWrap(W, H, b, "Latency distribution per configuration");
}

/** Configurations x situations heatmap. */
function familyHeat(cells: readonly CellMetrics[]): string {
  const fams = [...new Set(cells.flatMap((c) => Object.keys(c.byFamily)))].sort();
  if (!fams.length) return "";
  let h = `<div class="table-scroll"><table class="heat"><caption>Delivered rate by situation (seed families; recorded = real sessions)</caption><thead><tr><th scope="col">configuration</th>${fams.map((f) => `<th scope="col">${esc(f)}</th>`).join("")}</tr></thead><tbody>`;
  for (const c of sortCells(cells)) {
    h += `<tr><th scope="row">${esc(c.label)}</th>`;
    for (const f of fams) {
      const v = c.byFamily[f];
      h += v && Number.isFinite(v.est) ? `<td class="q${1 + Math.round(v.est * 6)}"${tip(`${c.label} · ${f}: ${ci(v, 1)} of ${v.n} cases`)}>${pct(v.est)}</td>` : `<td class="empty">–</td>`;
    }
    h += "</tr>";
  }
  return h + "</tbody></table></div>";
}

function findingList(cls: string, title: string, fs: readonly Finding[]): string {
  if (!fs.length) return "";
  return `<section class="finds ${cls}"><h3><span class="pill ${cls}">${cls === "good" ? "✓" : cls === "bad" ? "!" : "i"}</span>${title}</h3><ul>${fs.map((f) => `<li><strong>${esc(f.title)}.</strong> ${esc(f.detail)}</li>`).join("")}</ul></section>`;
}

function tile(label: string, value: string, sub: string): string {
  return `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div><div class="tile-sub">${esc(sub)}</div></div>`;
}

const CSS = `
/* Layout: one reading column (max 1080px) of numbered report sections; charts scroll sideways inside their own box on phones. */
:root{
  --bg:#f7f8f9;--surface:#fdfdfd;--ink:#14171a;--ink-2:#4b5258;--muted:#848b91;--rule:#e1e4e7;--axis:#c3c8cc;
  --accent:#2a78d6;--good:#0b7a0b;--bad:#c23434;--note:#6a7178;
  --s1:#2a78d6;--s2:#eb6834;--s3:#1baf7a;--s4:#eda100;--s5:#e87ba4;--s6:#008300;--s7:#6250d6;--s8:#e34948;--local:#9aa1a7;
  --q1:#e8f1fc;--q2:#cde2fb;--q3:#9ec5f4;--q4:#6da7ec;--q5:#3987e5;--q6:#256abf;--q7:#184f95;
  --qi-light:#0b0b0b;--qi-dark:#ffffff;
  --font-text:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;
  --font-data:"IBM Plex Mono",ui-monospace,"SF Mono",Menlo,monospace;
}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){
  --bg:#0f1113;--surface:#181b1e;--ink:#eef0f2;--ink-2:#c0c6cb;--muted:#8a9197;--rule:#2a2f33;--axis:#3a4046;
  --accent:#3987e5;--good:#3fb93f;--bad:#ef6b6b;--note:#9aa1a7;
  --s1:#3987e5;--s2:#d95926;--s3:#199e70;--s4:#c98500;--s5:#d55181;--s6:#0ca30c;--s7:#9085e9;--s8:#e66767;--local:#6b7278;
  --q1:#1b2633;--q2:#1d3550;--q3:#184f95;--q4:#1c5cab;--q5:#2a78d6;--q6:#5598e7;--q7:#9ec5f4;
  --qi-light:#eef0f2;--qi-dark:#0b0b0b;color-scheme:dark}}
:root[data-theme="dark"]{
  --bg:#0f1113;--surface:#181b1e;--ink:#eef0f2;--ink-2:#c0c6cb;--muted:#8a9197;--rule:#2a2f33;--axis:#3a4046;
  --accent:#3987e5;--good:#3fb93f;--bad:#ef6b6b;--note:#9aa1a7;
  --s1:#3987e5;--s2:#d95926;--s3:#199e70;--s4:#c98500;--s5:#d55181;--s6:#0ca30c;--s7:#9085e9;--s8:#e66767;--local:#6b7278;
  --q1:#1b2633;--q2:#1d3550;--q3:#184f95;--q4:#1c5cab;--q5:#2a78d6;--q6:#5598e7;--q7:#9ec5f4;
  --qi-light:#eef0f2;--qi-dark:#0b0b0b;color-scheme:dark}
*{box-sizing:border-box}
body{background:var(--bg);color:var(--ink);font:15px/1.55 var(--font-text);margin:0;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px));padding-block:32px 64px}
main{max-width:1080px;margin:0 auto;display:grid;gap:40px}
h1,h2,h3{text-wrap:balance;line-height:1.2;margin:0}
h1{font-size:30px;font-weight:600;letter-spacing:-0.01em}
h2{font-size:21px;font-weight:600;display:flex;gap:12px;align-items:baseline}
h2 .num{font:500 13px var(--font-data);color:var(--muted)}
h3{font-size:15px;font-weight:600;display:flex;gap:8px;align-items:center}
p{margin:0;max-width:72ch;color:var(--ink-2)}
section{display:grid;gap:14px;min-width:0}
header{display:grid;gap:10px}
.eyebrow{font:500 12px var(--font-data);letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.meta{font:13px var(--font-data);color:var(--ink-2);display:flex;flex-wrap:wrap;gap:6px 18px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.tile{background:var(--surface);border:1px solid var(--rule);border-radius:8px;padding:14px 16px;display:grid;gap:4px}
.tile-label{font-size:12px;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}
.tile-value{font:600 28px var(--font-data);font-variant-numeric:tabular-nums}
.tile-sub{font-size:13px;color:var(--ink-2)}
.findings{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;align-items:start}
.finds ul{margin:0;padding-left:18px;display:grid;gap:8px;color:var(--ink-2);font-size:14px}
.finds strong{color:var(--ink)}
.pill{display:inline-grid;place-items:center;width:20px;height:20px;border-radius:50%;font:600 12px var(--font-data);color:var(--surface)}
.pill.good{background:var(--good)}.pill.bad{background:var(--bad)}.pill.note{background:var(--note)}
.heatgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,500px),1fr));gap:16px;align-items:start}
.panel{background:var(--surface);border:1px solid var(--rule);border-radius:8px;padding:16px;display:grid;gap:10px;min-width:0}
.chart-scroll,.table-scroll{overflow-x:auto;min-width:0}
svg{width:100%;height:auto;display:block;font-family:var(--font-text)}
.grid{stroke:var(--rule);stroke-width:1}
.tick{fill:var(--muted);font:11px var(--font-data)}
.axis-title{fill:var(--muted);font-size:12px}
.rowlabel{fill:var(--ink);font-size:12.5px}
.value{fill:var(--ink-2);font:12px var(--font-data)}
.dotlabel{fill:var(--ink-2);font:11px var(--font-data)}
.bar{fill:var(--s1)}.bar.muted{fill:var(--axis)}
.whisker{stroke:var(--ink-2);stroke-width:1.5}
.box{fill:var(--s1);fill-opacity:.35;stroke:var(--s1);stroke-width:1.5}
.median{stroke:var(--ink);stroke-width:2.5}
.budget{stroke:var(--bad);stroke-width:1.5;stroke-dasharray:4 3}
.budget-label{fill:var(--bad);font:11px var(--font-data)}
.front{fill:none;stroke:var(--ink-2);stroke-width:1.5;stroke-dasharray:5 4}
.dot{stroke:var(--surface);stroke-width:2}
.hit{fill:transparent}
.mark:hover .bar,.mark:hover .box,.mark:hover .dot{filter:brightness(1.12)}
.s1{fill:var(--s1);background:var(--s1)}.s2{fill:var(--s2);background:var(--s2)}.s3{fill:var(--s3);background:var(--s3)}
.s4{fill:var(--s4);background:var(--s4)}.s5{fill:var(--s5);background:var(--s5)}.s6{fill:var(--s6);background:var(--s6)}
.s7{fill:var(--s7);background:var(--s7)}.s8{fill:var(--s8);background:var(--s8)}.local{fill:var(--local);background:var(--local)}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12.5px;color:var(--ink-2)}
.key{display:inline-flex;align-items:center;gap:6px}
.sw{width:12px;height:12px;border-radius:3px;display:inline-block}
.sw-line{width:18px;border-top:2px dashed var(--ink-2);display:inline-block}
table{border-collapse:collapse;font-size:13px;width:100%;font-variant-numeric:tabular-nums}
caption{text-align:left;font-size:13px;color:var(--ink-2);padding-bottom:8px}
th,td{padding:7px 10px;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top}
thead th{font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:500;white-space:nowrap}
td.num,td.q1,td.q2,td.q3,td.q4,td.q5,td.q6,td.q7{font-family:var(--font-data);text-align:right;white-space:nowrap}
.heat td{border:2px solid var(--surface)}
.q1{background:var(--q1);color:var(--qi-light)}.q2{background:var(--q2);color:var(--qi-light)}.q3{background:var(--q3);color:var(--qi-light)}
.q4{background:var(--q4);color:var(--qi-light)}.q5{background:var(--q5);color:var(--qi-dark)}.q6{background:var(--q6);color:var(--qi-dark)}.q7{background:var(--q7);color:var(--qi-dark)}
td.empty{color:var(--muted);text-align:center}
.mono{font-family:var(--font-data);font-size:12.5px}
.warn{color:var(--bad)}
ul.method{margin:0;padding-left:18px;display:grid;gap:8px;color:var(--ink-2);max-width:80ch}
code{font:12.5px var(--font-data);background:var(--rule);padding:1px 4px;border-radius:3px}
#tip{position:fixed;pointer-events:none;background:var(--ink);color:var(--bg);font:12px/1.4 var(--font-data);padding:6px 9px;border-radius:6px;max-width:340px;z-index:20}
@media (max-width:600px){h1{font-size:24px}.tile-value{font-size:24px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

const SCRIPT = `
(function(){var t=document.getElementById("tip");if(!t)return;
document.addEventListener("pointermove",function(e){var el=e.target.closest&&e.target.closest("[data-tip]");
if(!el){t.hidden=true;return}t.textContent=el.getAttribute("data-tip");t.hidden=false;
var x=e.clientX+14,y=e.clientY+14,w=t.offsetWidth,h=t.offsetHeight;
if(x+w>innerWidth-8)x=e.clientX-w-14;if(y+h>innerHeight-8)y=e.clientY-h-14;t.style.left=x+"px";t.style.top=y+"px"});
document.addEventListener("pointerleave",function(){t.hidden=true})})();
`;

export function benchHtml(r: BenchResult): string {
  const s = r.settings;
  const cells = sortCells(r.offline);
  const llm = cells.filter((c) => c.provider !== "local");
  const best = llm[0] ?? cells[0];
  const fastest = [...llm].sort((a, b) => a.latency.p50.est - b.latency.p50.est)[0];
  const bestE2e = [...(r.e2e ?? [])].filter((m) => m.sessions).sort((a, b) => b.netShare.est - a.netShare.est)[0];
  let n = 0;
  const h2 = (t: string) => `<h2><span class="num">${String(++n).padStart(2, "0")}</span>${esc(t)}</h2>`;
  const out: string[] = [];
  out.push(`<title>Pewter Ghost Benchmark</title><meta name="claude:viewport-fit-sides" content="cover">`);
  out.push(`<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap">`);
  out.push(`<style>${CSS}</style><main>`);
  out.push(`<header><div class="eyebrow">LLM autofill · offline suite + end-to-end sessions</div><h1>Pewter Ghost benchmark: ${esc(r.name)}</h1>`);
  out.push(`<p>How well each model and thinking budget turns a designer's strokes into a ghost that is well formed, playable by the physics agent and fast enough to show, and how much work the full loop saves a simulated designer.</p>`);
  out.push(
    `<div class="meta"><span>${esc(r.startedAt.slice(0, 16).replace("T", " "))} UTC</span>${r.commit ? `<span>commit ${esc(r.commit)}</span>` : ""}<span>prompt ${esc(r.promptVersion)}</span><span>${s.cases} cases × ${s.repeats} repeat(s)</span><span>call budget ${secs(s.budgetMs, 0)}</span><span>${r.offline.length} configurations</span></div></header>`,
  );
  if (best) {
    out.push(`<div class="tiles">`);
    out.push(tile("Best delivered rate", pct(best.delivered.est), `${best.label} · 95% CI ${pct(best.delivered.lo)}–${pct(best.delivered.hi)}`));
    out.push(tile("First-try playable", pct(best.playFirstTry.est), `of acting answers, ${best.label}`));
    if (fastest) out.push(tile("Fastest median call", secs(fastest.latency.p50.est, 2), fastest.label));
    if (bestE2e) out.push(tile("Designer work saved", pct(bestE2e.savedShare.est), `end to end, ${bestE2e.label}`));
    out.push(`</div>`);
  }
  out.push(`<section>${h2("What we found")}<div class="findings">${findingList("good", "Going well", r.findings.good)}${findingList("bad", "Not going well", r.findings.bad)}${findingList("note", "Notes", r.findings.notes)}</div></section>`);

  out.push(`<section>${h2("Leaderboard")}<p>Delivered: the share of all requests that would put a verified ghost on screen in the app. The answer must arrive inside the ${secs(s.budgetMs, 0)} call budget, act, and pass the validator, rule check and physics playtest on the first try. Whiskers are 95% intervals.</p>`);
  out.push(`<div class="panel">${barsWithCi(cells.map((c) => ({ label: c.label, v: c.delivered, note: `${c.cases} cases × ${c.repeats}`, muted: c.provider === "local" })), "Delivered rate per configuration", (v) => pct(v))}</div></section>`);

  out.push(`<section>${h2("Quality against speed")}<p>Each dot is a configuration; colour is the model. The dashed line joins the Pareto front: no other configuration is both faster and better.</p><div class="panel">${scatter(cells)}</div></section>`);

  if (llm.length) {
    out.push(`<section>${h2("Models × thinking budget")}<p>Darker is better in each grid. ⚠ marks a cell whose thinking setting the provider rejected.</p><div class="heatgrid">`);
    out.push(`<div class="panel">${heatmap(cells, (c) => c.delivered.est, (v) => pct(v), "Delivered rate")}</div>`);
    out.push(`<div class="panel">${heatmap(cells, (c) => c.playFirstTry.est, (v) => pct(v), "First-try playable (of acting answers)")}</div>`);
    out.push(`<div class="panel">${heatmap(cells, (c) => c.latency.p50.est, (v) => secs(v, 2), "Median latency", false)}</div>`);
    out.push(`<div class="panel">${heatmap(cells, (c) => c.tokens.thinking, (v) => tok(v), "Thinking tokens per call (provider count)", false)}</div>`);
    out.push(`</div></section>`);
  }

  out.push(`<section>${h2("Where answers go")}<p>Every call ends in one of these. Verification failures break down by reason in the table under the chart.</p><div class="panel">${outcomeBars(cells)}`);
  out.push(`<div class="table-scroll"><table><thead><tr><th scope="col">configuration</th><th scope="col">top reasons an answer was not shown</th></tr></thead><tbody>`);
  for (const c of cells) if (c.failures.length) out.push(`<tr><th scope="row">${esc(c.label)}</th><td>${c.failures.slice(0, 4).map((f) => `${esc(f.key)} <span class="mono">(${f.n})</span>`).join("<br>")}</td></tr>`);
  out.push(`</tbody></table></div></div></section>`);

  out.push(`<section>${h2("Latency")}<p>Box: middle half of calls; line inside: median; whisker: 10th to 90th percentile. The dashed line is the app's call budget: anything right of it is never shown.</p><div class="panel">${latencyBoxes(cells, s.budgetMs)}</div></section>`);

  const fh = familyHeat(cells);
  if (fh) out.push(`<section>${h2("By situation")}<p>The seed set groups cases by the situation the designer is in. Low cells are where the autofill struggles.</p><div class="panel">${fh}</div></section>`);

  if (r.comparisons.length || r.thinkingEffects.length) {
    out.push(`<section>${h2("Significance")}<p>Paired on the same cases (first repeat). McNemar exact test on delivered, Holm-corrected; median latency ratio with a Mann-Whitney U test.</p><div class="panel table-scroll"><table><thead><tr><th scope="col">comparison</th><th scope="col">n</th><th scope="col">delivered diff [95% CI]</th><th scope="col">wins / losses</th><th scope="col">p (Holm)</th><th scope="col">latency ×</th><th scope="col">latency p</th></tr></thead><tbody>`);
    const row = (name: string, c: (typeof r.comparisons)[number]) =>
      `<tr><th scope="row">${esc(name)}</th><td class="num">${c.n}</td><td class="num">${(c.deliveredDiff.est * 100).toFixed(1)} pt [${(c.deliveredDiff.lo * 100).toFixed(1)}, ${(c.deliveredDiff.hi * 100).toFixed(1)}]</td><td class="num">${c.mcnemar.c} / ${c.mcnemar.b}</td><td class="num${c.pAdj < 0.05 ? "" : ""}">${pv(c.pAdj)}${c.pAdj < 0.05 ? " *" : ""}</td><td class="num">${c.p50Ratio.toFixed(2)}×</td><td class="num">${pv(c.latency.p)}</td></tr>`;
    for (const c of r.comparisons) out.push(row(`${c.id} vs ${c.baseline}`, c));
    for (const e of r.thinkingEffects) out.push(row(`${e.model}: think ${e.to} vs ${e.from}`, e));
    out.push(`</tbody></table></div></section>`);
  }

  if (r.e2e?.length) {
    const d = s.designer;
    out.push(`<section>${h2("End to end: a simulated designer")}`);
    if (d)
      out.push(
        `<p>A scripted designer redraws ${d.buildCols} columns of each reference level (${esc((s.e2eLevels ?? []).join(", "))}) in real time: a column every ${d.colMs} ms, a ${(d.pauseMs / 1000).toFixed(1)} s pause every ${d.burst} columns. It looks at each ghost for ${d.reactMs} ms and accepts it when at least ${pct(d.acceptAt)} of its cells agree with the reference level. The app's fill loop, ghost manager, timing policy, patrol and verifier run unmodified.</p>`,
      );
    out.push(`<div class="panel">${barsWithCi(r.e2e.map((m) => ({ label: m.label, v: m.savedShare, note: `net ${pct(m.netShare.est)} after corrections` })), "Share of designer work done by accepted ghosts", (v) => pct(v))}`);
    out.push(`<div class="table-scroll"><table><thead><tr><th scope="col">configuration</th><th scope="col">sessions</th><th scope="col">work saved</th><th scope="col">net</th><th scope="col">ghosts/min</th><th scope="col">accepted</th><th scope="col">agreement</th><th scope="col">first ghost</th><th scope="col">calls/min</th><th scope="col">superseded</th><th scope="col">held, not sent</th><th scope="col">errors</th><th scope="col">call p50</th></tr></thead><tbody>`);
    for (const m of r.e2e)
      out.push(
        `<tr><th scope="row">${esc(m.label)}</th><td class="num">${m.sessions}</td><td class="num">${ci(m.savedShare)}</td><td class="num">${pct(m.netShare.est)}</td><td class="num">${m.ghostsPerMinute.toFixed(1)}</td><td class="num">${pct(m.acceptRate.est)}</td><td class="num">${pct(m.structural.est)}</td><td class="num">${Number.isFinite(m.firstGhostS) ? `${m.firstGhostS.toFixed(1)} s` : "–"}</td><td class="num">${m.callsPerMinute.toFixed(1)}</td><td class="num">${pct(m.supersededShare)}</td><td class="num">${m.heldNotSent}</td><td class="num">${pct(m.errorShare)}</td><td class="num">${secs(m.callP50Ms)}</td></tr>`,
      );
    out.push(`</tbody></table></div></div></section>`);
  }

  if (r.perf) {
    out.push(`<section>${h2("The rest of the pipeline")}<p>Time per call of every local stage on this machine (${esc(r.machine.platform)}, ${r.machine.cpus} CPUs). The app runs the agent in a Web Worker; here it runs in process.</p><div class="panel table-scroll"><table><thead><tr><th scope="col">stage</th><th scope="col">what</th><th scope="col">n</th><th scope="col">p50</th><th scope="col">p95</th><th scope="col">max</th><th scope="col">per second</th><th scope="col">note</th></tr></thead><tbody>`);
    for (const t of r.perf.stages)
      out.push(`<tr><th scope="row">${esc(t.stage)}</th><td>${esc(t.what)}</td><td class="num">${t.n}</td><td class="num">${ms1(t.p50)}</td><td class="num">${ms1(t.p95)}</td><td class="num">${ms1(t.max)}</td><td class="num">${Number.isFinite(t.perSecond) ? Math.round(t.perSecond).toLocaleString("en-US") : "–"}</td><td>${esc(t.note ?? "")}</td></tr>`);
    out.push(`</tbody></table></div></section>`);
  }

  out.push(`<section>${h2("All numbers")}<div class="panel table-scroll"><table><thead><tr><th scope="col">configuration</th><th scope="col">delivered</th><th scope="col">play 1st try</th><th scope="col">after send-back</th><th scope="col">schema</th><th scope="col">acted</th><th scope="col">expect met</th><th scope="col">coords</th><th scope="col">p50</th><th scope="col">p90</th><th scope="col">in budget</th><th scope="col">errors</th><th scope="col">tokens in/out/think</th><th scope="col">AUC</th><th scope="col">thinking sent</th></tr></thead><tbody>`);
  for (const c of cells)
    out.push(
      `<tr><th scope="row">${esc(c.label)}</th><td class="num">${ci(c.delivered)}</td><td class="num">${ci(c.playFirstTry)}</td><td class="num">${pct(c.playAfterSendBack.est)}</td><td class="num">${pct(c.schemaOk.est)}</td><td class="num">${pct(c.actRate.est)}</td><td class="num">${pct(c.expectMet.est)}</td><td class="num">${pct(c.coordAccuracy.est)}</td><td class="num">${secs(c.latency.p50.est, 2)}</td><td class="num">${secs(c.latency.p90, 2)}</td><td class="num">${pct(c.latency.withinBudget.est)}</td><td class="num">${pct(c.errorRate.est)}</td><td class="num">${tok(c.tokens.prompt)} / ${tok(c.tokens.output)} / ${tok(c.tokens.thinking)}</td><td class="num">${Number.isFinite(c.calibrationAuc) ? c.calibrationAuc.toFixed(2) : "–"}</td><td class="mono${c.thinkingMismatch ? " warn" : ""}">${esc(c.thinkingApplied)}</td></tr>`,
    );
  out.push(`</tbody></table></div></section>`);

  const meth = methodology(r).slice(2).map((l) => l.replace(/^- /, "").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>"));
  out.push(`<section>${h2("Method and caveats")}<ul class="method">${meth.map((l) => `<li>${l.replace(/&(?!amp;|lt;|gt;|quot;)/g, "&amp;")}</li>`).join("")}</ul></section>`);
  out.push(`</main><div id="tip" hidden></div><script>${SCRIPT}</script>`);
  return out.join("\n");
}
