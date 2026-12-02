import { describe, expect, it } from "vitest";
import { binomTwoSided, bootstrap, holm, mannWhitney, mcnemar, mean, normCdf, pairedDiff, pareto, quantile, stability, wilson } from "./stats";

describe("bench stats", () => {
  it("wilson matches the textbook interval", () => {
    const w = wilson(8, 10);
    expect(w.est).toBeCloseTo(0.8);
    expect(w.lo).toBeCloseTo(0.4902, 3);
    expect(w.hi).toBeCloseTo(0.9433, 3);
    expect(wilson(0, 0).est).toBeNaN();
    expect(wilson(0, 5).lo).toBe(0);
    expect(wilson(5, 5).hi).toBe(1);
  });

  it("quantile interpolates like numpy", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([10], 0.9)).toBe(10);
    expect(quantile([], 0.5)).toBeNaN();
    expect(quantile([3, 1, 2], 1)).toBe(3);
  });

  it("bootstrap is seeded and brackets the estimate", () => {
    const xs = Array.from({ length: 50 }, (_, i) => i);
    const a = bootstrap(xs, mean, { seed: 7 });
    const b = bootstrap(xs, mean, { seed: 7 });
    expect(a).toEqual(b);
    expect(a.lo).toBeLessThan(a.est);
    expect(a.hi).toBeGreaterThan(a.est);
  });

  it("exact binomial and McNemar", () => {
    expect(binomTwoSided(0, 0)).toBe(1);
    expect(binomTwoSided(0, 5)).toBeCloseTo(0.0625, 6);
    expect(binomTwoSided(5, 10)).toBe(1);
    const m = mcnemar([true, true, true, false, false, false, true, true], [true, false, false, false, true, false, false, false]);
    expect(m.b).toBe(4);
    expect(m.c).toBe(1);
    expect(m.p).toBeCloseTo(0.375, 6);
    expect(() => mcnemar([true], [])).toThrow();
  });

  it("normCdf", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.959964)).toBeCloseTo(0.975, 4);
    expect(normCdf(-1.959964)).toBeCloseTo(0.025, 4);
  });

  it("Mann-Whitney: clear shift is significant, identical samples are not", () => {
    const a = Array.from({ length: 30 }, (_, i) => 100 + i);
    const b = Array.from({ length: 30 }, (_, i) => 200 + i);
    const r = mannWhitney(a, b);
    expect(r.p).toBeLessThan(1e-6);
    expect(r.probALess).toBe(1);
    const same = mannWhitney(a, a);
    expect(same.p).toBeCloseTo(1, 6);
    expect(same.probALess).toBeCloseTo(0.5, 6);
  });

  it("holm keeps order and is monotone", () => {
    const adj = holm([0.01, 0.04, 0.03, NaN]);
    expect(adj[0]).toBeCloseTo(0.03);
    expect(adj[2]).toBeCloseTo(0.06);
    expect(adj[1]).toBeCloseTo(0.06);
    expect(adj[3]).toBeNaN();
  });

  it("pairedDiff", () => {
    const d = pairedDiff([false, false, true, true], [true, true, true, true], { seed: 3 });
    expect(d.est).toBeCloseTo(0.5);
  });

  it("pareto keeps the undominated points", () => {
    const pts = [
      { quality: 0.9, cost: 3000 },
      { quality: 0.8, cost: 1000 },
      { quality: 0.7, cost: 2000 }, // dominated by the second
      { quality: NaN, cost: 10 },
    ];
    expect(pareto(pts)).toEqual([0, 1]);
  });

  it("stability ignores items seen fewer than twice", () => {
    const s = stability([
      [true, true],
      [true, false],
      [false, false, false],
      [true, undefined],
    ]);
    expect(s.n).toBe(3);
    expect(s.k).toBe(2);
  });
});
