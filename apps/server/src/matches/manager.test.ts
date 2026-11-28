import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryMatchRepository } from "../testing/fakes.js";
import { FINISHED_CLEANUP_MS, JUDGE_GRACE_MS, MatchManager, RECONNECT_GRACE_MS, type MatchView } from "./manager.js";
import { ARRIVAL_MS, COUNTDOWN_MS, MATCH_DURATION_MS } from "./state.js";

const T0 = 1_000_000;

async function setup(now?: () => number) {
  const matches = new MemoryMatchRepository();
  const changes: MatchView[] = [];
  const manager = new MatchManager({ matches, now, onChange: (v) => changes.push(v) });
  const record = await matches.create(1);
  return { matches, changes, manager, record, code: record.inviteCode };
}

/** Fails the test with the error message instead of a confusing type error. */
function ok(result: MatchView | { error: string }): MatchView {
  if ("error" in result) throw new Error(result.error);
  return result;
}

async function startCountdown(now?: () => number) {
  const ctx = await setup(now);
  ok(await ctx.manager.join(ctx.code, "a", "Alice"));
  ok(await ctx.manager.join(ctx.code, "b", "Bob"));
  ctx.manager.ready(ctx.code, "a");
  ctx.manager.ready(ctx.code, "b");
  return ctx;
}

async function startActive() {
  const ctx = await startCountdown();
  await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
  return ctx;
}

function last(changes: MatchView[]): MatchView {
  return changes[changes.length - 1]!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("join", () => {
  it("rejects an unknown code", async () => {
    const { manager } = await setup();
    expect(await manager.join("NOPE00", "a", "Alice")).toEqual({ error: "Match not found" });
  });

  it("normalizes the code", async () => {
    const { manager, code } = await setup();
    const view = ok(await manager.join(`  ${code.toLowerCase()} `, "a", "Alice"));
    expect(view.code).toBe(code);
  });

  it("adds the player, saves them, and broadcasts", async () => {
    const { manager, matches, changes, record, code } = await setup();
    const view = ok(await manager.join(code, "a", "Alice"));

    expect(view.state.players.map((p) => p.id)).toEqual(["a"]);
    expect(view.serverNow).toBe(T0);
    expect(matches.players.get(record.id)?.get("a")).toBe("Alice");
    expect(changes).toHaveLength(1);
  });

  it("rejects a third player and does not save them", async () => {
    const { manager, matches, record, code } = await setup();
    ok(await manager.join(code, "a", "Alice"));
    ok(await manager.join(code, "b", "Bob"));

    expect(await manager.join(code, "c", "Carol")).toEqual({ error: "Match is full" });
    expect(matches.players.get(record.id)?.has("c")).toBe(false);
  });

  it("says the match already started when joining late", async () => {
    const { manager, code } = await startCountdown();
    expect(await manager.join(code, "c", "Carol")).toEqual({ error: "Match already started" });
  });

  it("takes the player back out if saving them fails", async () => {
    const { manager, matches, code } = await setup();
    vi.spyOn(matches, "addPlayer").mockRejectedValueOnce(new Error("db down"));

    await expect(manager.join(code, "a", "Alice")).rejects.toThrow("db down");
    // Joining again works, so the failed attempt left nothing behind
    expect(ok(await manager.join(code, "a", "Alice")).state.players.map((p) => p.id)).toEqual(["a"]);
  });

  it("rejects a match that is not loaded and no longer waiting", async () => {
    const { manager, matches, record, code } = await setup();
    matches.rows.set(record.id, { ...record, phase: "finished" });
    expect(await manager.join(code, "a", "Alice")).toEqual({ error: "Match is no longer available" });
  });

  it("treats a second join by the same player as a reconnect", async () => {
    const { manager, code } = await startActive();
    manager.disconnect(code, "a");

    const view = ok(await manager.join(code, "a", "Alice"));
    expect(view.state.players).toHaveLength(2);
    expect(view.state.players.find((p) => p.id === "a")?.connected).toBe(true);
  });
});

describe("ready and timers", () => {
  it("starts the countdown when both players are ready and saves it", async () => {
    const { changes, matches, record } = await startCountdown();
    expect(last(changes).state.phase).toBe("countdown");
    expect(matches.rows.get(record.id)?.phase).toBe("countdown");
  });

  it("goes active after the countdown", async () => {
    const { changes, matches, record } = await startCountdown();

    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS - 1);
    expect(last(changes).state.phase).toBe("countdown");

    await vi.advanceTimersByTimeAsync(1);
    expect(last(changes).state.phase).toBe("active");
    expect(matches.rows.get(record.id)?.phase).toBe("active");
  });

  it("retries a tick that fires before the server clock reaches its target", async () => {
    let skew = 0;
    const { changes } = await startCountdown(() => Date.now() - skew);
    // The clock steps back 50ms after the tick was scheduled (e.g. a clock adjustment)
    skew = 50;

    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
    expect(last(changes).state.phase).toBe("countdown");

    await vi.advanceTimersByTimeAsync(50);
    expect(last(changes).state.phase).toBe("active");
  });

  it("times out when the match duration runs out", async () => {
    const { changes } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS);

    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "timeout", winnerId: null });
  });

  it("ignores events for unknown codes", async () => {
    const { manager, changes } = await setup();
    manager.ready("NOPE00", "a");
    manager.forfeit("NOPE00", "a");
    manager.disconnect("NOPE00", "a");
    expect(changes).toHaveLength(0);
  });
});

describe("forfeit", () => {
  it("ends the match with the other player as winner", async () => {
    const { manager, changes, matches, record, code } = await startActive();
    manager.forfeit(code, "a");

    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "forfeit", winnerId: "b" });
    expect(matches.rows.get(record.id)).toMatchObject({ phase: "finished", winnerId: "b" });
  });
});

describe("disconnect", () => {
  it("removes the player while waiting, with no grace timer", async () => {
    const { manager, changes, code } = await setup();
    ok(await manager.join(code, "a", "Alice"));
    manager.disconnect(code, "a");

    expect(last(changes).state.players).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forfeits a player who stays away past the grace period", async () => {
    const { manager, changes, code } = await startActive();
    manager.disconnect(code, "a");
    expect(last(changes).state.phase).toBe("active");

    await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS);
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "forfeit", winnerId: "b" });
  });

  it("cancels the forfeit when the player reconnects in time", async () => {
    const { manager, changes, code } = await startActive();
    manager.disconnect(code, "a");
    await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS - 1);
    ok(await manager.join(code, "a", "Alice"));

    await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS);
    expect(last(changes).state.phase).toBe("active");
  });

  it("shows the forfeit deadline while disconnected and clears it on reconnect", async () => {
    const { manager, changes, code } = await startActive();
    const alice = () => last(changes).state.players.find((p) => p.id === "a");

    manager.disconnect(code, "a");
    expect(alice()).toMatchObject({ connected: false, forfeitsAt: Date.now() + RECONNECT_GRACE_MS });

    ok(await manager.join(code, "a", "Alice"));
    expect(alice()).toMatchObject({ connected: true, forfeitsAt: null });
  });
});

describe("onFinished", () => {
  /** Two players, countdown over, then `a` forfeits. Returns what onFinished saw. */
  async function finishByForfeit(matches: MemoryMatchRepository) {
    const seen: { matchId: string; endReason: string | null; savedPhase?: string }[] = [];
    const manager = new MatchManager({
      matches,
      onChange: () => {},
      onFinished: (record, state) => {
        seen.push({ matchId: record.id, endReason: state.endReason, savedPhase: matches.rows.get(record.id)?.phase });
      },
    });
    const record = await matches.create(1);
    ok(await manager.join(record.inviteCode, "a", "Alice"));
    ok(await manager.join(record.inviteCode, "b", "Bob"));
    manager.ready(record.inviteCode, "a");
    manager.ready(record.inviteCode, "b");
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);
    manager.forfeit(record.inviteCode, "a");
    manager.forfeit(record.inviteCode, "b"); // already finished: must not finish (or rate) it twice
    await vi.advanceTimersByTimeAsync(0); // let saveState and onFinished run
    return { seen, record };
  }

  it("runs once, after the finished state is saved", async () => {
    const { seen, record } = await finishByForfeit(new MemoryMatchRepository());
    expect(seen).toEqual([{ matchId: record.id, endReason: "forfeit", savedPhase: "finished" }]);
  });

  it("doesn't run when saving the finished state fails", async () => {
    const matches = new MemoryMatchRepository();
    const save = matches.saveState.bind(matches);
    vi.spyOn(matches, "saveState").mockImplementation((id, state) =>
      state.phase === "finished" ? Promise.reject(new Error("db down")) : save(id, state),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { seen } = await finishByForfeit(matches);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect(seen).toEqual([]);
  });
});

describe("cleanup", () => {
  it("drops a finished match from memory after the cleanup delay", async () => {
    const { manager, code } = await startActive();
    manager.forfeit(code, "a");

    // Still loaded: rejoining works and shows the result.
    expect(ok(await manager.join(code, "a", "Alice")).state.phase).toBe("finished");

    await vi.advanceTimersByTimeAsync(FINISHED_CLEANUP_MS);
    expect(await manager.join(code, "a", "Alice")).toEqual({ error: "Match is no longer available" });
  });
});

describe("submissionTarget", () => {
  it("returns 404 for an unknown code", async () => {
    const { manager } = await setup();
    expect(manager.submissionTarget("NOPE00", "a")).toEqual({ error: "Match not found", status: 404 });
  });

  it("returns 403 for a stranger, even while waiting", async () => {
    const { manager, code } = await setup();
    ok(await manager.join(code, "a", "Alice"));
    expect(manager.submissionTarget(code, "x")).toEqual({ error: "You are not in this match", status: 403 });
  });

  it("returns 409 for a player while waiting or in countdown", async () => {
    const { manager, code } = await setup();
    ok(await manager.join(code, "a", "Alice"));
    expect(manager.submissionTarget(code, "a")).toMatchObject({ status: 409 });

    ok(await manager.join(code, "b", "Bob"));
    manager.ready(code, "a");
    manager.ready(code, "b");
    expect(manager.submissionTarget(code, "a")).toMatchObject({ status: 409 });
  });

  it("gives the match and problem ids while active", async () => {
    const { manager, record, code } = await startActive();
    expect(manager.submissionTarget(code, "a")).toEqual({ matchId: record.id, problemId: record.problemId });
  });

  it("returns 409 once time is up, even before the tick fires", async () => {
    const { manager, code } = await startActive();
    // Moves the clock without running timers, so the time-up tick hasn't fired.
    vi.setSystemTime(T0 + COUNTDOWN_MS + MATCH_DURATION_MS);
    expect(manager.submissionTarget(code, "a")).toMatchObject({ status: 409 });
  });
});

describe("recordResult", () => {
  it("broadcasts progress and stays active", async () => {
    const { manager, changes, record } = await startActive();
    manager.recordResult(record.id, "a", { passed: 3, total: 5, accepted: false });

    const state = last(changes).state;
    expect(state.phase).toBe("active");
    expect(state.players.find((p) => p.id === "a")).toMatchObject({ passed: 3, total: 5 });
  });

  it("finishes the match when accepted, and saves it", async () => {
    const { manager, changes, matches, record } = await startActive();
    manager.recordResult(record.id, "a", { passed: 5, total: 5, accepted: true });

    expect(last(changes).state).toMatchObject({ phase: "finished", winnerId: "a", endReason: "solved" });
    expect(matches.rows.get(record.id)?.phase).toBe("finished");
  });

  it("ignores an unknown match id", async () => {
    const { manager, changes } = await startActive();
    const before = changes.length;
    manager.recordResult("no-such-id", "a", { passed: 1, total: 5, accepted: false });
    expect(changes).toHaveLength(before);
  });

  it("ignores results for a match that was cleaned up", async () => {
    const { manager, changes, record, code } = await startActive();
    manager.forfeit(code, "a");
    await vi.advanceTimersByTimeAsync(FINISHED_CLEANUP_MS);
    const before = changes.length;

    expect(() => manager.recordResult(record.id, "b", { passed: 5, total: 5, accepted: true })).not.toThrow();
    expect(changes).toHaveLength(before);
  });
});

describe("results judged by submit time", () => {
  it("counts a submit made in time whose result lands after time-up", async () => {
    const { manager, changes, record } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS - 1_000); // 1s left
    manager.submissionQueued(record.id, "s1");

    await vi.advanceTimersByTimeAsync(2_000); // past endsAt, still judging
    expect(last(changes).state.phase).toBe("active");

    manager.recordResult(record.id, "a", { passed: 5, total: 5, accepted: true }, "s1");
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "solved", winnerId: "a" });
  });

  it("times out as soon as the last pending result lands without a solve", async () => {
    const { manager, changes, record } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS - 1_000);
    manager.submissionQueued(record.id, "s1");
    await vi.advanceTimersByTimeAsync(2_000);

    manager.recordResult(record.id, "a", { passed: 2, total: 5, accepted: false }, "s1");
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "timeout" });
  });

  it("stops waiting after the grace period if a result never arrives", async () => {
    const { manager, changes, record } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS - 1_000);
    manager.submissionQueued(record.id, "s1");

    await vi.advanceTimersByTimeAsync(1_000 + JUDGE_GRACE_MS);
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "timeout" });
  });

  it("ignores a result it wasn't waiting for, instead of timing out a pending submit", async () => {
    const { manager, changes, record } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS - 1_000);
    manager.submissionQueued(record.id, "s1");
    await vi.advanceTimersByTimeAsync(2_000);

    manager.recordResult(record.id, "b", { passed: 5, total: 5, accepted: true }, "unknown");
    expect(last(changes).state.phase).toBe("active");

    manager.recordResult(record.id, "a", { passed: 5, total: 5, accepted: true }, "s1");
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "solved", winnerId: "a" });
  });

  it("stops waiting for a dropped submit", async () => {
    const { manager, changes, record } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS - 1_000);
    manager.submissionQueued(record.id, "s1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(last(changes).state.phase).toBe("active");

    manager.submissionDropped(record.id, "s1");
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "timeout" });
  });

  it("does not wait for a submit queued after time-up", async () => {
    const { manager, changes, record } = await startActive();
    await vi.advanceTimersByTimeAsync(MATCH_DURATION_MS - 1);
    vi.setSystemTime(Date.now() + 2); // clock passes endsAt before the timer fires
    manager.submissionQueued(record.id, "late");

    await vi.advanceTimersByTimeAsync(1);
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "timeout" });
  });
});

describe("seat", () => {
  it("ends as a no-show when nobody arrives within ARRIVAL_MS, and calls onFinished", async () => {
    const matches = new MemoryMatchRepository();
    const changes: MatchView[] = [];
    const finished: (string | null)[] = [];
    const manager = new MatchManager({
      matches,
      onChange: (v) => changes.push(v),
      onFinished: (_record, state) => {
        finished.push(state.endReason);
      },
    });
    const record = await matches.create(1);
    ok(await manager.seat(record.inviteCode, { id: "a", name: "Alice" }, { id: "b", name: "Bob" }));

    await vi.advanceTimersByTimeAsync(ARRIVAL_MS - 1);
    expect(last(changes).state.phase).toBe("waiting");
    expect(finished).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0); // let saveState and onFinished run
    expect(last(changes).state).toMatchObject({ phase: "finished", endReason: "no_show", winnerId: null });
    expect(matches.rows.get(record.id)?.phase).toBe("finished");
    expect(finished).toEqual(["no_show"]);
  });

  it("starts the countdown once both seated players arrive, and cancels the no-show", async () => {
    const { manager, changes, code } = await setup();
    ok(await manager.seat(code, { id: "a", name: "Alice" }, { id: "b", name: "Bob" }));

    ok(await manager.join(code, "a", "Alice"));
    manager.disconnect(code, "a"); // leaves before the start: keeps the seat
    ok(await manager.join(code, "a", "Alice"));
    ok(await manager.join(code, "b", "Bob"));
    expect(last(changes).state.phase).toBe("countdown");

    await vi.advanceTimersByTimeAsync(Math.max(ARRIVAL_MS, RECONNECT_GRACE_MS));
    expect(last(changes).state).toMatchObject({ phase: "active", endReason: null });
  });

  it("tells players a match aborted by a restart is over", async () => {
    const { manager, matches, code } = await setup();
    await matches.abortUnfinished();
    expect(await manager.join(code, "a", "Alice")).toEqual({
      error: "Match interrupted: the server restarted. No rating change.",
    });
  });

  it("doesn't let a third player join a seated match", async () => {
    const { manager, matches, record, code } = await setup();
    ok(await manager.seat(code, { id: "a", name: "Alice" }, { id: "b", name: "Bob" }));

    expect(await manager.join(code, "c", "Carol")).toEqual({ error: "Match is full" });
    expect(matches.players.get(record.id)?.has("c")).toBe(false);
    expect(manager.playerIn(code, ["c"])).toBeUndefined();
  });
});
