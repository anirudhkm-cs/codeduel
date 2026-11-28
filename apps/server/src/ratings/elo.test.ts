import { describe, expect, it } from "vitest";
import { expected, newRatings } from "./elo.js";

describe("expected", () => {
  it("is 0.5 for equal ratings", () => {
    expect(expected(1200, 1200)).toBe(0.5);
  });

  it("is symmetric: expected(a, b) + expected(b, a) === 1", () => {
    const pairs: [number, number][] = [
      [1200, 1200],
      [1500, 1200],
      [800, 2000],
      [1337, 1338],
    ];
    for (const [a, b] of pairs) {
      expect(expected(a, b) + expected(b, a)).toBeCloseTo(1, 10);
    }
  });
});

describe("newRatings", () => {
  it("moves equal ratings +16 / -16 on a win", () => {
    expect(newRatings(1200, 1200, 1)).toEqual({ a: 1216, b: 1184 });
  });

  it("leaves equal ratings unchanged on a draw", () => {
    expect(newRatings(1200, 1200, 0.5)).toEqual({ a: 1200, b: 1200 });
  });

  it("matches hand-worked numbers for a 200-point gap", () => {
    expect(newRatings(1400, 1200, 1)).toEqual({ a: 1408, b: 1192 }); // favourite wins: +8
    expect(newRatings(1200, 1400, 1)).toEqual({ a: 1224, b: 1376 }); // underdog wins: +24
  });

  it("moves points to the underdog on a draw", () => {
    expect(newRatings(1200, 1400, 0.5)).toEqual({ a: 1208, b: 1392 });
  });

  it("gives an underdog win more points than a favourite win", () => {
    const favouriteGain = newRatings(1400, 1200, 1).a - 1400;
    const underdogGain = newRatings(1200, 1400, 1).a - 1200;
    expect(favouriteGain).toBeGreaterThan(0);
    expect(underdogGain).toBeGreaterThan(favouriteGain);
  });

  it("conserves total rating exactly", () => {
    const cases: [number, number, 0 | 0.5 | 1][] = [
      [1200, 1200, 1],
      [1400, 1200, 0],
      [1311, 1287, 0.5],
      [900, 2100, 1],
    ];
    for (const [ra, rb, s] of cases) {
      const { a, b } = newRatings(ra, rb, s);
      expect(a + b).toBe(ra + rb);
    }
  });
});
