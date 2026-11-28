import { describe, expect, it } from "vitest";
import {
  BASE_WINDOW,
  MAX_WINDOW,
  WINDOW_GROWTH,
  findPairs,
  searchWindow,
  type QueueEntry,
} from "./pairing.js";

const NOW = 1_000_000;

/** A queue entry that has been waiting `waitedSec` seconds as of NOW. */
function entry(userId: string, rating: number, waitedSec = 0): QueueEntry {
  return { userId, rating, joinedAt: NOW - waitedSec * 1000 };
}

/** Pairs as sorted userId tuples, so assertions don't depend on who is listed first. */
function ids(pairs: [QueueEntry, QueueEntry][]): string[][] {
  return pairs.map(([a, b]) => [a.userId, b.userId].sort());
}

describe("searchWindow", () => {
  it("starts at the base window", () => {
    expect(searchWindow(0)).toBe(BASE_WINDOW);
    expect(BASE_WINDOW).toBe(50);
  });

  it("grows by 10 points per second waited", () => {
    expect(WINDOW_GROWTH).toBe(10);
    expect(searchWindow(1_000)).toBe(60);
    expect(searchWindow(10_000)).toBe(150);
    expect(searchWindow(2_500)).toBe(75);
  });

  it("stops growing at 400", () => {
    expect(MAX_WINDOW).toBe(400);
    expect(searchWindow(35_000)).toBe(400);
    expect(searchWindow(60_000)).toBe(400);
    expect(searchWindow(10 * 60_000)).toBe(400);
  });

  it("treats negative wait (clock skew) as zero", () => {
    expect(searchWindow(-5_000)).toBe(BASE_WINDOW);
  });
});

describe("findPairs", () => {
  it("pairs two players 30 points apart immediately", () => {
    const pairs = findPairs([entry("a", 1500), entry("b", 1530)], NOW);
    expect(ids(pairs)).toEqual([["a", "b"]]);
  });

  it("does not pair two players 300 apart until both have waited long enough", () => {
    // Fresh: both windows are 50.
    expect(findPairs([entry("a", 1200), entry("b", 1500)], NOW)).toEqual([]);

    // 24s each: window 290, still short of 300.
    expect(findPairs([entry("a", 1200, 24), entry("b", 1500, 24)], NOW)).toEqual([]);

    // 25s each: window 300, the gap fits.
    const pairs = findPairs([entry("a", 1200, 25), entry("b", 1500, 25)], NOW);
    expect(ids(pairs)).toEqual([["a", "b"]]);
  });

  it("requires the gap to fit both windows, not just the longer waiter's", () => {
    // veteran's window is 350, newcomer's is 50. Gap 300 fits only the veteran's.
    const veteran = entry("veteran", 1200, 30);
    const newcomer = entry("newcomer", 1500, 0);
    expect(findPairs([veteran, newcomer], NOW)).toEqual([]);
    expect(findPairs([newcomer, veteran], NOW)).toEqual([]);
  });

  it("lets the longest-waiting player pick first", () => {
    // If mid picked first it would take late (gap 15) and leave old alone.
    // old picks first and takes mid (gap 20), leaving late queued.
    const old = entry("old", 1500, 20);
    const mid = entry("mid", 1520, 0);
    const late = entry("late", 1535, 5);

    // Input order is deliberately not wait order.
    const pairs = findPairs([mid, late, old], NOW);
    expect(ids(pairs)).toEqual([["mid", "old"]]);
  });

  it("picks the closest-rated opponent that fits", () => {
    const picker = entry("picker", 1500, 10);
    const pairs = findPairs(
      [picker, entry("far", 1540), entry("closest", 1480), entry("near", 1530)],
      NOW,
    );
    expect(ids(pairs)[0]).toEqual(["closest", "picker"]);
  });

  it("puts no one in two pairs and leaves the odd player queued", () => {
    const queue = ["a", "b", "c", "d", "e"].map((id, i) => entry(id, 1500 + i, 5 - i));
    const pairs = findPairs(queue, NOW);

    expect(pairs).toHaveLength(2);
    const pairedIds = pairs.flat().map((e) => e.userId);
    expect(new Set(pairedIds).size).toBe(pairedIds.length);

    const leftOver = queue.filter((e) => !pairedIds.includes(e.userId));
    expect(leftOver).toHaveLength(1);
  });

  it("never pairs a user with themselves (same user in two tabs)", () => {
    const tab1 = entry("u1", 1500, 10);
    const tab2 = entry("u1", 1500, 0);
    expect(findPairs([tab1, tab2], NOW)).toEqual([]);

    // With a real opponent available, u1 pairs with them, not with their other tab.
    const pairs = findPairs([tab1, tab2, entry("u2", 1510)], NOW);
    expect(ids(pairs)).toEqual([["u1", "u2"]]);
  });
});
