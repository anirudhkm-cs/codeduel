import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatchManager } from "../matches/manager.js";
import type { ProblemRepository } from "../problems/repository.js";
import { MemoryMatchRepository, problems } from "../testing/fakes.js";
import { MatchmakingQueue, TICK_MS, type QueueDeps, type Searcher } from "./queue.js";

const T0 = 1_000_000;

function searcher(userId: string, rating = 1500): Searcher {
  return { userId, playerId: `user:${userId}`, name: userId, rating };
}

function setup(overrides: Partial<QueueDeps> = {}) {
  // The manager must read the same repository the queue creates matches in.
  const matches = (overrides.matches as MemoryMatchRepository | undefined) ?? new MemoryMatchRepository();
  const manager = new MatchManager({ matches, now: () => Date.now(), onChange: () => {} });
  const matched: { userId: string; code: string }[] = [];
  const queue = new MatchmakingQueue({
    problems,
    matches,
    manager,
    onMatched: (userId, code) => matched.push({ userId, code }),
    now: () => Date.now(),
    ...overrides,
  });
  return { queue, matches, manager, matched };
}

/** A MemoryMatchRepository whose create() takes `delayMs` (fake time) to finish. */
function slowMatches(delayMs: number) {
  const matches = new MemoryMatchRepository();
  const create = matches.create.bind(matches);
  matches.create = async (problemId) => {
    await new Promise((r) => setTimeout(r, delayMs));
    return create(problemId);
  };
  return matches;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("MatchmakingQueue", () => {
  it("matches two compatible players into the same seated match", async () => {
    const { queue, matches, matched } = setup();
    queue.join(searcher("a", 1500));
    queue.join(searcher("b", 1530));

    await queue.tick();

    expect(matched.map((m) => m.userId).sort()).toEqual(["a", "b"]);
    expect(matched[0]!.code).toBe(matched[1]!.code);

    const record = await matches.getByCode(matched[0]!.code);
    expect(record).not.toBeNull();
    expect([...matches.players.get(record!.id)!.keys()].sort()).toEqual(["user:a", "user:b"]);

    expect(queue.status("a")).toBeNull();
    expect(queue.status("b")).toBeNull();
  });

  it("keeps a lone player queued with a growing window", async () => {
    const { queue, matched } = setup();
    queue.join(searcher("a"));

    await queue.tick();
    expect(matched).toEqual([]);
    expect(queue.status("a")).toEqual({ waitedMs: 0, window: 50 });

    vi.advanceTimersByTime(1_000);
    expect(queue.status("a")).toEqual({ waitedMs: 1_000, window: 60 });
  });

  it("never matches a player who left", async () => {
    const { queue, matched } = setup();
    queue.join(searcher("a"));
    queue.join(searcher("b"));
    queue.leave("b");

    await queue.tick();

    expect(matched).toEqual([]);
    expect(queue.status("b")).toBeNull();
    expect(queue.status("a")).not.toBeNull();
  });

  it("treats a second join by the same user as one entry and keeps the earlier joinedAt", async () => {
    const { queue, matched } = setup();
    queue.join(searcher("a"));
    vi.advanceTimersByTime(3_000);
    queue.join(searcher("a")); // second tab

    expect(queue.status("a")!.waitedMs).toBe(3_000);

    await queue.tick();
    expect(matched).toEqual([]); // can't be paired with their own other tab
  });

  it("puts both players back with their old joinedAt when createMatch fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: ProblemRepository = {
      ...problems,
      random: async () => {
        throw new Error("db down");
      },
    };
    const { queue, matched } = setup({ problems: broken });

    queue.join(searcher("a"));
    queue.join(searcher("b"));
    vi.advanceTimersByTime(2_000);

    await queue.tick();

    expect(matched).toEqual([]);
    expect(queue.status("a")!.waitedMs).toBe(2_000);
    expect(queue.status("b")!.waitedMs).toBe(2_000);
  });

  it("never matches anyone twice when ticks overlap", async () => {
    const matches = slowMatches(500);
    const { queue, matched } = setup({ matches });
    queue.join(searcher("a"));
    queue.join(searcher("b"));

    const first = queue.tick();
    const second = queue.tick(); // called before the first finishes
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([first, second]);

    expect(matched).toHaveLength(2);
    expect(matches.rows.size).toBe(1);
  });

  it("start() doesn't overlap a slow tick with the next one", async () => {
    const matches = slowMatches(TICK_MS * 2.5);
    const { queue, matched } = setup({ matches });
    queue.join(searcher("a"));
    queue.join(searcher("b"));

    queue.start();
    await vi.advanceTimersByTimeAsync(TICK_MS * 4);
    queue.stop();

    expect(matched).toHaveLength(2);
    expect(matches.rows.size).toBe(1);
  });

  describe("cancelling while the match is being created", () => {
    /** A repository whose create() fails after `delayMs`, like a database going down mid-pairing. */
    function failingMatches(delayMs: number) {
      const matches = new MemoryMatchRepository();
      matches.create = async () => {
        await new Promise((r) => setTimeout(r, delayMs));
        throw new Error("db down");
      };
      return matches;
    }

    it("doesn't put a player who cancelled back in the queue when the pairing fails", async () => {
      const { queue } = setup({ matches: failingMatches(500) });
      vi.spyOn(console, "error").mockImplementation(() => {});
      queue.join(searcher("a"));
      queue.join(searcher("b"));

      const tick = queue.tick();
      queue.leave("a"); // Cancel, while the match is being created
      await vi.advanceTimersByTimeAsync(500);
      await tick;

      expect(queue.status("a")).toBeNull();
      expect(queue.status("b")).not.toBeNull(); // b didn't cancel, so b keeps searching
    });

    it("treats cancel-then-search-again mid-pairing as still searching", async () => {
      const { queue } = setup({ matches: failingMatches(500) });
      vi.spyOn(console, "error").mockImplementation(() => {});
      queue.join(searcher("a"));
      queue.join(searcher("b"));

      const tick = queue.tick();
      queue.leave("a");
      queue.join(searcher("a"));
      await vi.advanceTimersByTimeAsync(500);
      await tick;

      expect(queue.status("a")?.waitedMs).toBe(500); // back with the original joinedAt
    });

    it("still makes the match when it succeeds; the room handles a no-show", async () => {
      const { queue, matched } = setup({ matches: slowMatches(500) });
      queue.join(searcher("a"));
      queue.join(searcher("b"));

      const tick = queue.tick();
      queue.leave("a");
      await vi.advanceTimersByTimeAsync(500);
      await tick;

      expect(matched.map((m) => m.userId).sort()).toEqual(["a", "b"]);
      expect(queue.status("a")).toBeNull();
    });
  });

  it("puts both back in the queue if the manager can't seat them", async () => {
    const manager: QueueDeps["manager"] = {
      seat: async () => ({ error: "Match is already live" }),
      unfinishedMatchFor: () => undefined,
    };
    const { queue, matched } = setup({ manager });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    queue.join(searcher("a"));
    queue.join(searcher("b"));

    await queue.tick();

    expect(error).toHaveBeenCalled();
    expect(matched).toEqual([]);
    expect(queue.status("a")).not.toBeNull();
    expect(queue.status("b")).not.toBeNull();
  });

  it("drops someone who joined a private match since queueing", async () => {
    const { queue, manager, matches, matched } = setup();
    queue.join(searcher("a"));
    queue.join(searcher("b"));
    const { inviteCode } = await matches.create(1);
    await manager.join(inviteCode, "user:a", "a");

    await queue.tick();

    expect(matched).toEqual([]);
    expect(queue.status("a")).toBeNull();
    expect(queue.status("b")).not.toBeNull(); // still searching for someone else
  });

  it("doesn't requeue seated players when telling one of them fails", async () => {
    const told: string[] = [];
    const { queue } = setup({
      onMatched: (userId) => {
        told.push(userId);
        if (userId === "a") throw new Error("socket gone");
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    queue.join(searcher("a"));
    queue.join(searcher("b"));

    await queue.tick();

    expect(told.sort()).toEqual(["a", "b"]); // b is still told
    expect(queue.status("a")).toBeNull();
    expect(queue.status("b")).toBeNull();
  });
});
