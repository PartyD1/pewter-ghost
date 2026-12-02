import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AgentClient } from "@physsim";
import { parseSave } from "../../../apps/editor/src/level/save";
import { quickCases } from "../__fixtures__/fakes";
import { runPerf } from "./perf";

const agent = new AgentClient({ worker: null });
afterAll(() => agent.dispose());

describe("runPerf", () => {
  it("times every stage and beats a reference level", async () => {
    const cases = await quickCases(["gap-run-3", "stairs-up-2wide"]);
    const r = parseSave(readFileSync(path.resolve(__dirname, "../../../levels/reference/story-1.json"), "utf8"));
    if (!r.ok) throw new Error(r.error);
    const p = await runPerf(cases, [{ name: "story-1", snapshot: r.snapshot }], { agent, rounds: 1 });
    expect(p.stages.map((s) => s.stage)).toEqual(["request build", "prompt render", "answer parse", "algo filler", "markov filler", "validator", "verify (agent)", "level beat"]);
    for (const s of p.stages) expect(s.n).toBeGreaterThan(0);
    expect(p.levels[0].beatable).toBe(true);
  }, 60_000);
});
