/**
 * `eval bench`: the whole benchmark in one command.
 *
 *   npm run eval -- bench --models algo,gemini:gemini-3.7-flash,openrouter:z-ai/glm-5.3-flash \
 *     --thinking off,1024,4096 --repeats 2 --e2e --perf --name lab-2026-12
 *
 * Phases (each optional): offline suite over the eval cases for every model x
 * thinking level (--no-offline to skip), end-to-end simulated designer
 * sessions (--e2e), component timings (--perf). Writes
 * eval/reports/bench-<name>.{md,html,json}.
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LevelSnapshot } from "../../../apps/editor/src/contracts";
import { PROMPT_VERSION } from "../../../apps/editor/src/fill/prompt";
import { parseSave } from "../../../apps/editor/src/level/save";
import type { LoopAgent } from "../../../apps/editor/src/session";
import { DEFAULT_CONFIG } from "../../../apps/editor/src/suggest/config";
import { modelFromEnv, providerFromEnv, type ProviderEnv } from "../../../proxy/src/provider";
import type { Upstream } from "../../../proxy/src/upstream";
import { ArgError } from "../args";
import type { CallCache } from "../live";
import type { EvalCase } from "../types";
import { DEFAULT_DESIGNER, e2eMetrics, runE2E, type DesignerOptions, type E2ELevel } from "./e2e";
import { computeFindings, type BenchResult, type ThinkingEffect } from "./findings";
import { cellMetrics, compareToBaseline, runOffline, type OfflineCell } from "./offline";
import { runPerf } from "./perf";
import { hasKeyFor, planTargets, thinkingLabel, thinkingRank, upstreamFor, type Target } from "./targets";

export const DEFAULT_E2E_LEVELS = ["parkour-1", "maze-1", "collect-a-thon-1", "story-1", "speedrun-1"];

export interface BenchPlan {
  name: string;
  models: string[];
  thinking: string[];
  repeats: number;
  budgetMs: number;
  /** Upstream deadline (longer than the budget, so slow answers are measured rather than cut). */
  timeoutMs: number;
  temperature: number;
  concurrency: number;
  baseline?: string;
  offline: boolean;
  e2e: boolean;
  e2eLevels: string[];
  e2eModels?: string[];
  designer: DesignerOptions;
  perf: boolean;
  perfRounds: number;
  refresh: boolean;
}

export interface BenchDeps {
  root: string;
  env: ProviderEnv;
  log: (s: string) => void;
  cases: () => EvalCase[];
  caseSources: string;
  agent: LoopAgent;
  cache?: CallCache;
  /** Test hook: replace the live upstreams. */
  upstream?: (t: Target) => Upstream;
  now?: () => Date;
}

/** The env's own provider and model, as a model spec (the default LLM target). */
export function envModelSpec(env: ProviderEnv): string | null {
  try {
    const p = providerFromEnv(env);
    return `${p}:${modelFromEnv(env, p)}`;
  } catch {
    return null;
  }
}

export function loadReferenceLevel(root: string, name: string): LevelSnapshot {
  const f = path.join(root, "levels/reference", `${name}.json`);
  if (!existsSync(f)) throw new ArgError(`level ${name} not found (${path.relative(root, f)})`);
  const r = parseSave(readFileSync(f, "utf8"));
  if (!r.ok) throw new ArgError(`level ${name}: ${r.error}`);
  return r.snapshot;
}

/** First column after the level's opening section (levels/index.json), else 12. */
export function buildStart(root: string, name: string): number {
  try {
    const idx = JSON.parse(readFileSync(path.join(root, "levels/index.json"), "utf8")) as { levels: { name: string; sections?: { x1: number }[] }[] };
    const l = idx.levels.find((x) => x.name === name);
    if (l?.sections?.length) return l.sections[0].x1 + 1;
  } catch {
    /* fall through */
  }
  return 12;
}

function gitCommit(root: string): string | undefined {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return undefined;
  }
}

/** Thinking-level comparisons inside each model: lowest level as the baseline. */
export function thinkingEffects(cells: readonly OfflineCell[], budgetMs: number): ThinkingEffect[] {
  const groups = new Map<string, OfflineCell[]>();
  for (const c of cells) {
    if (c.target.provider === "local") continue;
    const k = `${c.target.provider}:${c.target.model}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const out: ThinkingEffect[] = [];
  for (const [model, g] of groups) {
    if (g.length < 2) continue;
    const sorted = [...g].sort((a, b) => thinkingRank(a.target.thinking) - thinkingRank(b.target.thinking));
    const base = sorted[0];
    const byId = new Map(sorted.map((c) => [c.target.id, c]));
    for (const cmp of compareToBaseline(sorted, base.target.id, budgetMs))
      out.push({ ...cmp, model: model.replace(/^gemini:/, ""), from: thinkingLabel(base.target.thinking), to: thinkingLabel(byId.get(cmp.id)!.target.thinking) });
  }
  return out;
}

export async function runBench(plan: BenchPlan, deps: BenchDeps): Promise<BenchResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const { targets: all, skipped } = planTargets(plan.models, plan.thinking);
  const targets: Target[] = [];
  for (const t of all) {
    if (deps.upstream || hasKeyFor(t, deps.env)) targets.push(t);
    else skipped.push({ spec: t.id, why: `no ${t.provider} key in the environment` });
  }
  if (!targets.length) throw new ArgError("no target can run (missing keys?)");
  const upstream = deps.upstream ?? ((t: Target) => upstreamFor(t, deps.env, plan.timeoutMs));
  deps.log(`bench ${plan.name}: ${targets.length} configuration(s): ${targets.map((t) => t.id).join(", ")}`);

  let cases: EvalCase[] = [];
  let offline: OfflineCell[] = [];
  if (plan.offline || plan.perf) cases = deps.cases();
  if (plan.offline) {
    offline = await runOffline(targets, cases, {
      repeats: plan.repeats,
      concurrency: plan.concurrency,
      callTimeoutMs: plan.budgetMs,
      agent: deps.agent,
      log: deps.log,
      upstream,
      cache: deps.cache,
      refresh: plan.refresh,
      temperature: plan.temperature,
      now,
    });
  }
  const metrics = offline.map((c) => cellMetrics(c, plan.budgetMs));
  const baseline = plan.baseline ?? targets[0].id;
  const comparisons = offline.some((c) => c.target.id === baseline) ? compareToBaseline(offline, baseline, plan.budgetMs) : [];

  let e2e: BenchResult["e2e"];
  let e2eSessions: BenchResult["e2eSessions"];
  if (plan.e2e) {
    const levels: E2ELevel[] = plan.e2eLevels.map((name) => ({ name, target: loadReferenceLevel(deps.root, name), x0: buildStart(deps.root, name) }));
    const e2eTargets = plan.e2eModels?.length ? planTargets(plan.e2eModels, plan.thinking).targets.filter((t) => targets.some((x) => x.id === t.id) || t.provider === "local") : targets;
    const sessions = await runE2E(e2eTargets, levels, { designer: plan.designer, agent: deps.agent, upstream, log: deps.log });
    e2e = e2eTargets.filter((t) => sessions.some((s) => s.target === t.id)).map((t) => e2eMetrics(t, sessions.filter((s) => s.target === t.id)));
    e2eSessions = sessions.map((s) => ({
      target: s.target,
      level: s.level,
      durationMs: s.durationMs,
      work: s.work,
      saved: s.savedByGhost,
      corrections: s.corrections,
      ghosts: s.ghosts.length,
      accepted: s.ghosts.filter((g) => g.outcome === "accepted" || g.outcome === "partial").length,
      calls: s.calls.length,
      ...(s.error ? { error: s.error } : {}),
    }));
  }

  let perf: BenchResult["perf"];
  if (plan.perf) {
    const names = DEFAULT_E2E_LEVELS.concat(["parkour-2", "maze-2", "collect-a-thon-2", "story-2", "speedrun-2", "parkour-3", "maze-3", "collect-a-thon-3", "story-3", "speedrun-3"]);
    const levels = names.filter((n) => existsSync(path.join(deps.root, "levels/reference", `${n}.json`))).map((name) => ({ name, snapshot: loadReferenceLevel(deps.root, name) }));
    perf = await runPerf(cases, levels, { agent: deps.agent, rounds: plan.perfRounds, log: deps.log });
  }

  const base: Omit<BenchResult, "findings"> = {
    name: plan.name,
    startedAt,
    finishedAt: now().toISOString(),
    commit: gitCommit(deps.root),
    promptVersion: PROMPT_VERSION,
    machine: { platform: `${os.platform()} ${os.arch()}`, cpus: os.cpus().length, node: process.versions.node },
    settings: {
      models: plan.models,
      thinking: plan.thinking,
      repeats: plan.repeats,
      cases: cases.length,
      caseSources: deps.caseSources,
      budgetMs: plan.budgetMs,
      temperature: plan.temperature,
      baseline,
      ...(plan.e2e ? { designer: plan.designer, e2eLevels: plan.e2eLevels } : {}),
    },
    skipped,
    offline: metrics,
    comparisons,
    thinkingEffects: thinkingEffects(offline, plan.budgetMs),
    ...(e2e ? { e2e, e2eSessions } : {}),
    ...(perf ? { perf } : {}),
  };
  return { ...base, findings: computeFindings(base) };
}

export const DEFAULT_PLAN: Omit<BenchPlan, "name" | "models"> = {
  thinking: ["off"],
  repeats: 1,
  budgetMs: DEFAULT_CONFIG.callTimeoutMs,
  timeoutMs: 60_000,
  temperature: 0.2,
  concurrency: 4,
  offline: true,
  e2e: false,
  e2eLevels: DEFAULT_E2E_LEVELS,
  designer: DEFAULT_DESIGNER,
  perf: false,
  perfRounds: 5,
  refresh: false,
};
