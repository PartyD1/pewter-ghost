/**
 * Benchmark targets: which model, through which provider, with how much thinking.
 *
 *   --models gemini:gemini-3.7-flash,openrouter:z-ai/glm-5.3-flash,bayleaf:openrouter:z-ai/glm-5.3-flash,algo
 *   --thinking off,512,2048,default        (crossed with every LLM model)
 *   --models gemini:gemini-3.8-flash@2048  (a model pinned to one thinking level: not crossed)
 *
 * A model spec is `provider:model[@thinking]`; the provider is gemini,
 * openrouter or bayleaf (the first `:`-separated part, the rest is the model
 * id, so BayLeaf's `openrouter:...` ids pass through). A bare id starting with
 * `gemini` is a Gemini model; `algo`, `markov` and `recorded` need no provider
 * (no model call, no thinking).
 *
 * Thinking levels: `off` (= 0), a token budget N, `default` (send nothing:
 * the model's own default), or an effort word (minimal, low, medium, high:
 * OpenRouter / BayLeaf `reasoning.effort`; Gemini has no effort setting, so
 * those cells are skipped for Gemini models and say why).
 *
 * The upstream is built with the proxy's own provider.ts from a copy of the
 * environment with this cell's provider, model and thinking settings, so the
 * benchmark calls the model exactly as the app's proxy does.
 */
import { GeminiUpstream } from "../../../proxy/src/gemini";
import { OpenRouterUpstream } from "../../../proxy/src/openrouter";
import { PROVIDERS, type Provider, type ProviderEnv, upstreamFromEnv } from "../../../proxy/src/provider";
import type { Upstream } from "../../../proxy/src/upstream";
import { ArgError } from "../args";
import { isLocalFiller } from "../fillers";

export const EFFORTS = ["minimal", "low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];

/** How much the model may think. */
export type Thinking = { kind: "budget"; tokens: number } | { kind: "default" } | { kind: "effort"; effort: Effort } | { kind: "none" };

export interface Target {
  /** Stable id used in file names and tables: `<provider>:<model>@<thinking>`. */
  id: string;
  /** Short label for charts. */
  label: string;
  provider: Provider | "local";
  /** Model id the provider is called with (or algo / markov / recorded). */
  model: string;
  thinking: Thinking;
}

export const thinkingLabel = (t: Thinking): string =>
  t.kind === "budget" ? (t.tokens <= 0 ? "off" : String(t.tokens)) : t.kind === "default" ? "default" : t.kind === "effort" ? t.effort : "-";

/** Sort key: off < budgets by size < efforts < default. */
export function thinkingRank(t: Thinking): number {
  if (t.kind === "none") return -1;
  if (t.kind === "budget") return Math.max(0, t.tokens);
  if (t.kind === "effort") return 1e6 + EFFORTS.indexOf(t.effort);
  return 2e6;
}

export function parseThinking(s: string): Thinking {
  const v = s.trim().toLowerCase();
  if (v === "off" || v === "0" || v === "none") return { kind: "budget", tokens: 0 };
  if (v === "default" || v === "auto") return { kind: "default" };
  if ((EFFORTS as readonly string[]).includes(v)) return { kind: "effort", effort: v as Effort };
  const n = Number(v);
  if (Number.isInteger(n) && n > 0) return { kind: "budget", tokens: n };
  throw new ArgError(`thinking level "${s}": off, a token budget, default, or ${EFFORTS.join("/")}`);
}

/** Short model name for labels: the part after the last `/` or `:`. */
const shortModel = (m: string) => m.split(/[/:]/).pop() || m;

function make(provider: Target["provider"], model: string, thinking: Thinking): Target {
  const th = thinkingLabel(thinking);
  const local = provider === "local";
  return {
    id: local ? model : `${provider}:${model}@${th}`,
    label: local ? model : `${shortModel(model)}${provider === "gemini" ? "" : ` (${provider})`} · think ${th}`,
    provider,
    model,
    thinking,
  };
}

export interface TargetPlan {
  targets: Target[];
  /** Cells that cannot run, with the reason (shown in the report). */
  skipped: { spec: string; why: string }[];
}

/** Expand model specs x thinking levels into targets. */
export function planTargets(modelSpecs: readonly string[], thinkingSpecs: readonly string[]): TargetPlan {
  const levels = (thinkingSpecs.length ? thinkingSpecs : ["off"]).map(parseThinking);
  const out: Target[] = [];
  const skipped: TargetPlan["skipped"] = [];
  const seen = new Set<string>();
  const push = (t: Target) => {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      out.push(t);
    }
  };
  for (const raw of modelSpecs) {
    const spec = raw.trim();
    if (!spec) continue;
    if (isLocalFiller(spec) || spec === "recorded") {
      push(make("local", spec, { kind: "none" }));
      continue;
    }
    const at = spec.lastIndexOf("@");
    const body = at > 0 ? spec.slice(0, at) : spec;
    const pinned = at > 0 ? [parseThinking(spec.slice(at + 1))] : null;
    const colon = body.indexOf(":");
    const head = colon > 0 ? body.slice(0, colon) : "";
    let provider: Provider;
    let model: string;
    if ((PROVIDERS as readonly string[]).includes(head)) {
      provider = head as Provider;
      model = body.slice(colon + 1);
    } else if (body.startsWith("gemini")) {
      provider = "gemini";
      model = body;
    } else throw new ArgError(`model "${spec}": write provider:model (${PROVIDERS.join(", ")}), or algo / markov / recorded`);
    if (!model) throw new ArgError(`model "${spec}": no model id after the provider`);
    for (const th of pinned ?? levels) {
      if (provider === "gemini" && th.kind === "effort") {
        skipped.push({ spec: `${provider}:${model}@${th.effort}`, why: "Gemini takes a token budget, not an effort level" });
        continue;
      }
      push(make(provider, model, th));
    }
  }
  if (!out.length) throw new ArgError("no benchmark targets (give --models)");
  return { targets: out, skipped };
}

/** The environment provider.ts should see for this target (thinking settings replaced, never merged). */
export function envFor(t: Target, base: ProviderEnv, timeoutMs: number): ProviderEnv {
  if (t.provider === "local") throw new Error(`envFor: ${t.id} makes no model call`);
  const env: ProviderEnv = {
    ...base,
    LLM_PROVIDER: t.provider,
    VITE_LLM_MODEL_NAME: t.model,
    GEMINI_MODEL: t.model,
    OPENROUTER_MODEL: t.model,
    BAYLEAF_MODEL: t.model,
    PROXY_UPSTREAM_TIMEOUT_MS: String(timeoutMs),
    PROXY_THINKING_BUDGET: "",
    PROXY_REASONING_EFFORT: "",
  };
  if (t.thinking.kind === "budget") env.PROXY_THINKING_BUDGET = String(t.thinking.tokens);
  if (t.thinking.kind === "effort") env.PROXY_REASONING_EFFORT = t.thinking.effort;
  return env;
}

/** True when the provider this target needs has a key (BayLeaf works keyless on campus). */
export function hasKeyFor(t: Target, env: ProviderEnv): boolean {
  if (t.provider === "local") return true;
  if (t.provider === "gemini") return !!(env.VITE_LLM_API_KEY || env.GEMINI_API_KEY);
  if (t.provider === "openrouter") return !!env.OPENROUTER_API_KEY;
  return true;
}

export function upstreamFor(t: Target, base: ProviderEnv, timeoutMs: number, fetchImpl?: typeof fetch): Upstream {
  return upstreamFromEnv(envFor(t, base, timeoutMs), fetchImpl);
}

/**
 * What thinking setting the upstream still sends after the run. The upstreams
 * drop a field for good when the API rejects it, so a cell asked for 2048
 * thinking tokens may in fact have run without: the report flags it.
 */
export function thinkingApplied(up: Upstream): string {
  if (up instanceof GeminiUpstream) return up.thinkingBudget === null ? "default (not sent)" : String(up.thinkingBudget);
  if (up instanceof OpenRouterUpstream) return up.reasoning === null ? "default (not sent)" : JSON.stringify(up.reasoning);
  return "unknown";
}

/** What the target asked for, in the same words as thinkingApplied. */
export function thinkingRequested(t: Target): string {
  const th = t.thinking;
  if (th.kind === "none") return "-";
  if (t.provider === "gemini") return th.kind === "budget" ? String(th.tokens) : "default (not sent)";
  if (th.kind === "default") return "default (not sent)";
  if (th.kind === "effort") return JSON.stringify({ effort: th.effort, exclude: true });
  return JSON.stringify(th.tokens <= 0 ? { enabled: false } : { max_tokens: th.tokens, exclude: true });
}
