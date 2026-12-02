import { afterAll, describe, expect, it } from "vitest";
import { AgentClient } from "@physsim";
import { answerJson } from "../../../apps/editor/src/fill/prompt";
import { decline, FakeUpstream, nextToFrontier, quickCases } from "../__fixtures__/fakes";
import { runBench, thinkingEffects, DEFAULT_PLAN, envModelSpec } from "./index";
import { benchHtml, benchMarkdown, outcomeShares } from "./render";
import { runOffline } from "./offline";
import { planTargets } from "./targets";
import path from "node:path";

const agent = new AgentClient({ worker: null });
afterAll(() => agent.dispose());
const ROOT = path.resolve(__dirname, "../../..");

describe("bench end to end (fake models)", () => {
  it("runs, finds, and renders markdown and html", async () => {
    const cases = await quickCases(["stairs-up-2wide", "gap-run-3", "erasing"]);
    const r = await runBench(
      { ...DEFAULT_PLAN, name: "t", models: ["algo", "gemini:gemini-fake"], thinking: ["off", "1024"], repeats: 2 },
      {
        root: ROOT,
        env: {},
        log: () => undefined,
        cases: () => cases,
        caseSources: "test",
        agent,
        upstream: (t) => new FakeUpstream(t.model, () => (t.id.endsWith("@off") ? answerJson(nextToFrontier(cases[1].request)) : answerJson(decline))),
      },
    );
    expect(r.offline.map((c) => c.id)).toEqual(["algo", "gemini:gemini-fake@off", "gemini:gemini-fake@1024"]);
    expect(r.comparisons).toHaveLength(2);
    expect(r.thinkingEffects).toHaveLength(1);
    expect(r.thinkingEffects[0]).toMatchObject({ model: "gemini-fake", from: "off", to: "1024" });
    expect(r.findings.good.length + r.findings.bad.length + r.findings.notes.length).toBeGreaterThan(0);
    for (const c of r.offline) {
      const shares = outcomeShares(c);
      expect(shares.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1, 6);
    }
    const md = benchMarkdown(r);
    expect(md).toContain("## Leaderboard");
    expect(md).toContain("## Thinking budget effects");
    const html = benchHtml(r);
    expect(html).toMatch(/^<title>Pewter Ghost Benchmark<\/title>/);
    expect(html).toContain("<svg");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).not.toContain("undefined");
    expect(html).not.toMatch(/NaN%/);
  }, 60_000);

  it("thinkingEffects compares within a model only", async () => {
    const cases = await quickCases(["gap-run-3"]);
    const { targets } = planTargets(["gemini:a", "gemini:b"], ["off", "512"]);
    const cells = await runOffline(targets, cases, { repeats: 1, concurrency: 1, callTimeoutMs: 6000, agent, log: () => undefined, upstream: (t) => new FakeUpstream(t.model, () => answerJson(decline)) });
    const eff = thinkingEffects(cells, 6000);
    expect(eff.map((e) => `${e.model}:${e.from}->${e.to}`)).toEqual(["a:off->512", "b:off->512"]);
  }, 30_000);

  it("envModelSpec follows the proxy's provider choice", () => {
    expect(envModelSpec({ VITE_LLM_API_KEY: "k" })).toBe("gemini:gemini-3.7-flash");
    expect(envModelSpec({ LLM_PROVIDER: "bayleaf", BAYLEAF_MODEL: "openrouter:x/y" })).toBe("bayleaf:openrouter:x/y");
    expect(envModelSpec({ LLM_PROVIDER: "nope" })).toBeNull();
  });
});
