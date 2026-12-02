/**
 * Component performance: how long each non-model stage of the loop takes on
 * this machine, so the report can say where the time goes besides the model.
 *
 *   request build   window + brief + measured numbers (cases.ts requestFor, the app's builders)
 *   prompt render   fill/prompt.ts renderFillPrompt
 *   answer parse    fill/prompt.ts parseModelAnswer on a JSON answer
 *   algo / markov   the rule-based fillers' proposal
 *   validator       verify/validate.ts on a converted suggestion
 *   verify (agent)  verify/pipeline.ts verifyOnce: validator + physics playtest of the section
 *   level beat      the playtest agent from the start to the flag of each reference level
 *
 * Each stage runs over every input `rounds` times after one warm-up pass;
 * the report gives p50 / p95 / max and throughput.
 */
import type { LevelSnapshot, Suggestion } from "../../../apps/editor/src/contracts";
import { convertModelAnswer } from "../../../apps/editor/src/fill/answer";
import { answerJson, parseModelAnswer, renderFillPrompt } from "../../../apps/editor/src/fill/prompt";
import { validateSuggestion } from "../../../apps/editor/src/verify/validate";
import { verifyOnce } from "../../../apps/editor/src/verify/pipeline";
import type { AgentLike } from "../../../apps/editor/src/verify/playability";
import { verifyBeatable } from "../../../levels/lib/verify";
import { hashRequest, levelFor, requestFor } from "../cases";
import { localAnswerer } from "../fillers";
import { DEFAULT_RUN_CONFIG } from "../run";
import type { EvalCase } from "../types";
import { mean, quantile } from "./stats";

export interface StageTiming {
  stage: string;
  what: string;
  n: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
  /** Operations per second at the mean. */
  perSecond: number;
  note?: string;
}

const now = () => performance.now();

function timing(stage: string, what: string, ms: readonly number[], note?: string): StageTiming {
  const m = mean(ms);
  return { stage, what, n: ms.length, p50: quantile(ms, 0.5), p95: quantile(ms, 0.95), max: Math.max(...ms), mean: m, perSecond: m > 0 ? 1000 / m : Infinity, ...(note ? { note } : {}) };
}

async function timeEach<T>(items: readonly T[], rounds: number, fn: (x: T) => unknown | Promise<unknown>): Promise<number[]> {
  for (const x of items) await fn(x); // warm-up
  const out: number[] = [];
  for (let r = 0; r < rounds; r++)
    for (const x of items) {
      const t0 = now();
      await fn(x);
      out.push(now() - t0);
    }
  return out;
}

export interface PerfResult {
  stages: StageTiming[];
  levels: { name: string; beatable: boolean; ms: number; seconds?: number; nodes: number }[];
}

export async function runPerf(cases: readonly EvalCase[], levels: readonly { name: string; snapshot: LevelSnapshot }[], o: { agent: AgentLike; rounds?: number; log?: (s: string) => void }): Promise<PerfResult> {
  const rounds = o.rounds ?? 5;
  const log = o.log ?? (() => undefined);
  const cfg = DEFAULT_RUN_CONFIG;
  const usable = cases.filter((c) => !!c.level);
  const reqs = usable.map((c) => ({ c, req: requestFor(c, cfg)! })).filter((x) => x.req);
  const algo = localAnswerer("algo");
  const markov = localAnswerer("markov");
  const answers = reqs.map(({ req }) => algo(req).answer);
  const texts = answers.map((a) => answerJson(a));
  const suggestions = reqs
    .map(({ c, req }, i) => ({ level: levelFor(c), s: convertModelAnswer(answers[i], req, { filler: "algo", requestHash: hashRequest(req), latencyMs: 0, id: `perf-${c.id}` }).suggestion }))
    .filter((x): x is { level: ReturnType<typeof levelFor>; s: Suggestion } => !!x.s);

  const stages: StageTiming[] = [];
  log(`perf: ${reqs.length} request(s), ${suggestions.length} suggestion(s), ${rounds} round(s)`);
  stages.push(timing("request build", "window + brief + measures per request", await timeEach(usable, rounds, (c) => requestFor(c, cfg))));
  stages.push(timing("prompt render", "system + user message + schema", await timeEach(reqs, rounds, ({ req }) => renderFillPrompt(req))));
  stages.push(timing("answer parse", "model JSON -> checked answer", await timeEach(texts, rounds, (t) => parseModelAnswer(t))));
  stages.push(timing("algo filler", "rule-based proposal", await timeEach(reqs, rounds, ({ req }) => algo(req))));
  stages.push(timing("markov filler", "Markov-chain proposal", await timeEach(reqs, rounds, ({ req }) => markov(req))));
  stages.push(timing("validator", "shape, measure, repeat, rules", await timeEach(suggestions, rounds, ({ level, s }) => validateSuggestion(level, s))));
  const verifyMs = await timeEach(suggestions, Math.max(1, Math.floor(rounds / 2)), ({ level, s }) => verifyOnce(level, s, { agent: o.agent }));
  stages.push(timing("verify (agent)", "validator + physics playtest of the section", verifyMs, "in-process agent (the app runs it in a Web Worker)"));

  const lv: PerfResult["levels"] = [];
  for (const l of levels) {
    const r = verifyBeatable(l.snapshot, { capMs: 30_000 });
    lv.push({ name: l.name, beatable: r.beatable, ms: r.ms, seconds: r.seconds, nodes: r.nodes });
    log(`  ${l.name}: ${r.beatable ? "beaten" : "not beaten"} in ${Math.round(r.ms)} ms`);
  }
  if (lv.length) stages.push(timing("level beat", "agent: start to flag, whole reference level", lv.map((l) => l.ms), `${lv.filter((l) => l.beatable).length}/${lv.length} beaten`));
  return { stages, levels: lv };
}
