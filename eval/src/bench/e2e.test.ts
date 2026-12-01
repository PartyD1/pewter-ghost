import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AgentClient } from "@physsim";
import { answerJson } from "../../../apps/editor/src/fill/prompt";
import { parseSave } from "../../../apps/editor/src/level/save";
import { TILE, type LevelSnapshot } from "../../../apps/editor/src/contracts";
import { decline, FakeUpstream } from "../__fixtures__/fakes";
import { agreement, e2eMetrics, runSession, startingLevel, workIn, type DesignerOptions } from "./e2e";
import { planTargets } from "./targets";

const agent = new AgentClient({ worker: null });
afterAll(() => agent.dispose());

const ROOT = path.resolve(__dirname, "../../..");
function level(name: string): LevelSnapshot {
  const r = parseSave(readFileSync(path.join(ROOT, "levels/reference", `${name}.json`), "utf8"));
  if (!r.ok) throw new Error(r.error);
  return r.snapshot;
}

const FAST: DesignerOptions = { buildCols: 10, colMs: 20, burst: 5, pauseMs: 1500, reactMs: 80, acceptAt: 0.6, tailMs: 1500 };

describe("e2e helpers", () => {
  const target = level("parkour-1");
  it("clears the build region and counts the work", () => {
    const s = startingLevel(target, 12);
    expect(s.cells.every((c, i) => (i % s.w >= 12 ? c === 0 : c === target.cells[i]))).toBe(true);
    expect(s.entities.every((e) => e.x < 12)).toBe(true);
    expect(workIn(s, target, 12, 32)).toBeGreaterThan(0);
    expect(workIn(target, target, 12, 20)).toBe(target.entities.filter((e) => e.x >= 12 && e.x < 20).length);
  });

  it("agreement: structural vs exact", () => {
    const solidAt = target.cells.findIndex((c) => c === TILE.GRASS || c === TILE.DIRT);
    const x = solidAt % target.w;
    const y = Math.floor(solidAt / target.w);
    const other = target.cells[solidAt] === TILE.GRASS ? TILE.DIRT : TILE.GRASS;
    expect(agreement([{ type: "add", x, y, tile: other }], target)).toEqual({ structural: 1, exact: 0 });
    expect(agreement([{ type: "add", x, y, tile: target.cells[solidAt] }], target)).toEqual({ structural: 1, exact: 1 });
    expect(agreement([{ type: "remove", x, y }], target).structural).toBe(0);
    expect(agreement([], target).structural).toBe(0);
  });
});

describe("runSession", () => {
  it("the rule-based filler shows ghosts the designer judges; the level ends as the target", async () => {
    const [t] = planTargets(["algo"], []).targets;
    const r = await runSession(t, { name: "parkour-1", target: level("parkour-1"), x0: 12 }, {
      designer: FAST,
      agent,
      upstream: () => {
        throw new Error("no model");
      },
      log: () => undefined,
      config: { algoDelayMedianMs: 30, algoDelaySigma: 0 },
    });
    expect(r.error).toBeUndefined();
    expect(r.finalMatches).toBe(true);
    expect(r.calls.length).toBeGreaterThan(0);
    expect(r.work).toBeGreaterThan(0);
    for (const g of r.ghosts) expect(g.structural).toBeGreaterThanOrEqual(0);
    const m = e2eMetrics(t, [r]);
    expect(m.sessions).toBe(1);
    expect(m.calls).toBe(r.calls.length);
  }, 30_000);

  it("an LLM target goes through LLMFiller and the in-process proxy", async () => {
    const [t] = planTargets(["gemini:gemini-fake"], ["off"]).targets;
    const up = new FakeUpstream("gemini-fake", () => answerJson(decline));
    const r = await runSession(t, { name: "maze-1", target: level("maze-1"), x0: 12 }, { designer: FAST, agent, upstream: () => up, log: () => undefined });
    expect(r.error).toBeUndefined();
    expect(up.calls.length).toBeGreaterThan(0);
    expect(r.calls.some((c) => c.act === false)).toBe(true);
    expect(r.ghosts).toHaveLength(0);
    expect(r.finalMatches).toBe(true);
  }, 30_000);
});
