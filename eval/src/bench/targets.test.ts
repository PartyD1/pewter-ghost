import { describe, expect, it } from "vitest";
import { GeminiUpstream } from "../../../proxy/src/gemini";
import { OpenRouterUpstream } from "../../../proxy/src/openrouter";
import { envFor, parseThinking, planTargets, thinkingApplied, thinkingRank, thinkingRequested, upstreamFor } from "./targets";

const ENV = { VITE_LLM_API_KEY: "AIzaTEST-not-real", OPENROUTER_API_KEY: "sk-or-TEST", PROXY_REASONING_EFFORT: "low", PROXY_THINKING_BUDGET: "500" };

describe("bench targets", () => {
  it("parses thinking levels", () => {
    expect(parseThinking("off")).toEqual({ kind: "budget", tokens: 0 });
    expect(parseThinking("2048")).toEqual({ kind: "budget", tokens: 2048 });
    expect(parseThinking("default")).toEqual({ kind: "default" });
    expect(parseThinking("High")).toEqual({ kind: "effort", effort: "high" });
    expect(() => parseThinking("-3")).toThrow();
    expect(() => parseThinking("lots")).toThrow();
  });

  it("crosses models with thinking levels, keeps pinned ones and local fillers alone", () => {
    const p = planTargets(["gemini:gemini-3.7-flash", "bayleaf:openrouter:z-ai/glm-5.3-flash@low", "algo", "gemini-2.5-flash"], ["off", "1024", "medium"]);
    expect(p.targets.map((t) => t.id)).toEqual([
      "gemini:gemini-3.7-flash@off",
      "gemini:gemini-3.7-flash@1024",
      "bayleaf:openrouter:z-ai/glm-5.3-flash@low",
      "algo",
      "gemini:gemini-2.5-flash@off",
      "gemini:gemini-2.5-flash@1024",
    ]);
    expect(p.skipped.map((s) => s.spec)).toEqual(["gemini:gemini-3.7-flash@medium", "gemini:gemini-2.5-flash@medium"]);
    expect(p.targets[2].label).toBe("glm-5.3-flash (bayleaf) · think low");
    expect(() => planTargets(["gpt-4"], [])).toThrow(/provider:model/);
    expect(() => planTargets([], [])).toThrow();
  });

  it("orders thinking levels", () => {
    const r = ["default", "high", "off", "4096", "512"].map((s) => thinkingRank(parseThinking(s)));
    expect([...r].sort((a, b) => a - b)).toEqual([r[2], r[4], r[3], r[1], r[0]]);
  });

  it("replaces the .env thinking settings instead of merging them", () => {
    const [t] = planTargets(["openrouter:x/y@2048"], []).targets;
    const env = envFor(t, ENV, 9000);
    expect(env.PROXY_REASONING_EFFORT).toBe("");
    expect(env.PROXY_THINKING_BUDGET).toBe("2048");
    expect(env.LLM_PROVIDER).toBe("openrouter");
    expect(env.PROXY_UPSTREAM_TIMEOUT_MS).toBe("9000");
    const [d] = planTargets(["gemini:gemini-3.7-flash@default"], []).targets;
    expect(envFor(d, ENV, 1).PROXY_THINKING_BUDGET).toBe("");
  });

  it("builds the proxy's upstream and reports what thinking it sends", () => {
    const [g, o, oe] = planTargets(["gemini:gemini-3.7-flash@512", "openrouter:x/y@off", "openrouter:x/y@high"], []).targets;
    const gu = upstreamFor(g, ENV, 5000);
    expect(gu).toBeInstanceOf(GeminiUpstream);
    expect(thinkingApplied(gu)).toBe("512");
    expect(thinkingRequested(g)).toBe("512");
    const ou = upstreamFor(o, ENV, 5000);
    expect(ou).toBeInstanceOf(OpenRouterUpstream);
    expect(thinkingApplied(ou)).toBe(thinkingRequested(o));
    expect(thinkingApplied(upstreamFor(oe, ENV, 5000))).toBe(thinkingRequested(oe));
  });
});
