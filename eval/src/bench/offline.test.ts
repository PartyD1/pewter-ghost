import { afterAll, describe, expect, it } from "vitest";
import { AgentClient } from "@physsim";
import { answerJson } from "../../../apps/editor/src/fill/prompt";
import { decline, FakeUpstream, nextToFrontier, quickCases } from "../__fixtures__/fakes";
import { cellMetrics, compareToBaseline, delivered, failureKey, runOffline } from "./offline";
import { planTargets } from "./targets";
import type { CaseResult } from "../types";

const agent = new AgentClient({ worker: null });
afterAll(() => agent.dispose());

const base: CaseResult = { id: "a", sessionId: "s", seq: 0, mode: "auto", requestHash: "h", latencyMs: 100, schemaOk: true, act: true, cells: 1, dropped: 0, firstTryOk: true };

describe("offline outcomes", () => {
  it("delivered needs act, first try and the budget", () => {
    expect(delivered(base, 500)).toBe(true);
    expect(delivered({ ...base, latencyMs: 900 }, 500)).toBe(false);
    expect(delivered({ ...base, firstTryOk: false }, 500)).toBe(false);
    expect(delivered({ ...base, act: false }, 500)).toBe(false);
    expect(delivered({ ...base, error: "boom" }, 500)).toBe(false);
  });

  it("failure keys group reasons without their numbers", () => {
    expect(failureKey({ ...base, firstTryOk: false, firstStage: "measure", firstReason: "gap at x=41 is 1 wide and 7 up" })).toBe("measure: gap at x=# is # wide and # up");
    expect(failureKey({ ...base, error: "upstream timed out after 20000 ms" })).toBe("call: timed out");
    expect(failureKey({ ...base, schemaOk: false })).toBe("schema: answer did not parse");
    expect(failureKey(base)).toBe("");
  });
});

describe("runOffline", () => {
  it("runs local and fake-LLM targets with repeats and compares them", async () => {
    const cases = await quickCases(["stairs-up-2wide", "gap-run-3", "erasing"]);
    const { targets } = planTargets(["algo", "gemini:gemini-fake"], ["off", "512"]);
    const ups = new Map<string, FakeUpstream>();
    const cells = await runOffline(targets, cases, {
      repeats: 2,
      concurrency: 2,
      callTimeoutMs: 6000,
      agent,
      log: () => undefined,
      upstream: (t) => {
        // the 512 cell declines everything; the off cell sends no text at all
        const u = new FakeUpstream(t.model, () => (t.id.endsWith("@512") ? answerJson(decline) : null));
        ups.set(t.id, u);
        return u;
      },
    });
    expect(cells.map((c) => c.target.id)).toEqual(["algo", "gemini:gemini-fake@off", "gemini:gemini-fake@512"]);
    expect(cells[0].runs).toHaveLength(1); // local filler: one repeat
    expect(cells[1].runs).toHaveLength(2);
    expect(ups.get("gemini:gemini-fake@512")!.calls.length).toBe(6);

    const m = cells.map((c) => cellMetrics(c, 6000));
    expect(m[0].cases).toBe(3);
    expect(m[2].actRate.est).toBe(0);
    expect(m[2].delivered.est).toBe(0);
    expect(m[2].stability?.est).toBe(1);
    // the "off" fake answers null text: schema fails, nothing delivered
    expect(m[1].schemaOk.est).toBe(0);
    expect(m[1].failures[0].key).toMatch(/schema|call/);

    const cmp = compareToBaseline(cells, "algo", 6000);
    expect(cmp.map((c) => c.id)).toEqual(["gemini:gemini-fake@off", "gemini:gemini-fake@512"]);
    expect(cmp[0].n).toBe(3);
    expect(cmp.every((c) => c.pAdj >= c.mcnemar.p)).toBe(true);
  });

  it("scores a fake model that answers well", async () => {
    const cases = await quickCases(["gap-run-3"]);
    const { targets } = planTargets(["gemini:gemini-good"], ["off"]);
    const cells = await runOffline(targets, cases, {
      repeats: 1,
      concurrency: 1,
      callTimeoutMs: 6000,
      agent,
      log: () => undefined,
      upstream: (t) =>
        new FakeUpstream(t.model, () => answerJson(nextToFrontier(cases[0].request))),
    });
    const m = cellMetrics(cells[0], 6000);
    expect(m.schemaOk.est).toBe(1);
    expect(m.actRate.est).toBe(1);
    expect(m.tokens.prompt).toBe(1000);
    expect(Number.isFinite(m.latency.p50.est)).toBe(true);
  });
});
