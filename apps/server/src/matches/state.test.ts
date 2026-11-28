import { describe, expect, it } from "vitest";
import {
  ARRIVAL_MS,
  COUNTDOWN_MS,
  initialState,
  MATCH_DURATION_MS,
  RECONNECT_GRACE_MS,
  reduce,
  type MatchEvent,
  type MatchState,
} from "./state.js";

const T0 = 1_000_000;

function apply(state: MatchState, events: MatchEvent[], now = T0): MatchState {
  return events.reduce((s, e) => reduce(s, e, now), state);
}

function waiting(): MatchState {
  return apply(initialState(), [
    { type: "join", playerId: "a", name: "Alice" },
    { type: "join", playerId: "b", name: "Bob" },
  ]);
}

function countdown(): MatchState {
  return apply(waiting(), [
    { type: "ready", playerId: "a" },
    { type: "ready", playerId: "b" },
  ]);
}

function active(): MatchState {
  return reduce(countdown(), { type: "tick" }, T0 + COUNTDOWN_MS);
}

function player(state: MatchState, id: string) {
  return state.players.find((p) => p.id === id);
}

describe("initialState", () => {
  it("starts empty and waiting", () => {
    expect(initialState()).toEqual({
      phase: "waiting",
      players: [],
      startsAt: null,
      endsAt: null,
      arriveBy: null,
      winnerId: null,
      endReason: null,
    });
  });
});

describe("join", () => {
  it("adds players with fresh state", () => {
    const state = waiting();
    expect(state.players).toEqual([
      { id: "a", name: "Alice", ready: false, connected: true, forfeitsAt: null, passed: 0, total: 0 },
      { id: "b", name: "Bob", ready: false, connected: true, forfeitsAt: null, passed: 0, total: 0 },
    ]);
  });

  it("ignores a third player", () => {
    const state = reduce(waiting(), { type: "join", playerId: "c", name: "Carol" }, T0);
    expect(state.players.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("ignores a duplicate join", () => {
    const once = reduce(initialState(), { type: "join", playerId: "a", name: "Alice" }, T0);
    const twice = reduce(once, { type: "join", playerId: "a", name: "Alice again" }, T0);
    expect(twice).toBe(once);
  });

  it("ignores joins after the match has left waiting", () => {
    const state = countdown();
    expect(reduce(state, { type: "join", playerId: "c", name: "Carol" }, T0)).toBe(state);
  });
});

describe("ready", () => {
  it("does not start the countdown until both players are ready", () => {
    const state = reduce(waiting(), { type: "ready", playerId: "a" }, T0);
    expect(state.phase).toBe("waiting");
    expect(player(state, "a")?.ready).toBe(true);
    expect(player(state, "b")?.ready).toBe(false);
  });

  it("does not start with a single ready player", () => {
    const state = apply(initialState(), [
      { type: "join", playerId: "a", name: "Alice" },
      { type: "ready", playerId: "a" },
    ]);
    expect(state.phase).toBe("waiting");
  });

  it("starts the countdown and schedules start/end when both are ready", () => {
    expect(countdown()).toMatchObject({
      phase: "countdown",
      startsAt: T0 + COUNTDOWN_MS,
      endsAt: T0 + COUNTDOWN_MS + MATCH_DURATION_MS,
    });
  });

  it("ignores unknown players", () => {
    const state = waiting();
    expect(reduce(state, { type: "ready", playerId: "zzz" }, T0)).toBe(state);
  });
});

describe("disconnect / reconnect", () => {
  it("removes a player who disconnects while waiting", () => {
    const state = reduce(waiting(), { type: "disconnect", playerId: "a" }, T0);
    expect(state.players.map((p) => p.id)).toEqual(["b"]);
  });

  it("marks a player disconnected once the match has started", () => {
    const state = reduce(active(), { type: "disconnect", playerId: "a" }, T0);
    expect(state.players).toHaveLength(2);
    expect(player(state, "a")).toMatchObject({ connected: false, forfeitsAt: T0 + RECONNECT_GRACE_MS });
  });

  it("marks a player connected again on reconnect", () => {
    const state = apply(active(), [
      { type: "disconnect", playerId: "a" },
      { type: "reconnect", playerId: "a" },
    ]);
    expect(player(state, "a")).toMatchObject({ connected: true, forfeitsAt: null });
  });

  it("ignores unknown players", () => {
    const state = active();
    expect(reduce(state, { type: "disconnect", playerId: "zzz" }, T0)).toBe(state);
    expect(reduce(state, { type: "reconnect", playerId: "zzz" }, T0)).toBe(state);
  });
});

describe("tick", () => {
  it("stays in countdown before startsAt", () => {
    const state = countdown();
    expect(reduce(state, { type: "tick" }, T0 + COUNTDOWN_MS - 1)).toBe(state);
  });

  it("moves countdown → active at startsAt", () => {
    expect(active().phase).toBe("active");
  });

  it("stays active before endsAt", () => {
    const state = active();
    expect(reduce(state, { type: "tick" }, state.endsAt! - 1)).toBe(state);
  });

  it("finishes with a timeout and no winner at endsAt", () => {
    const state = active();
    expect(reduce(state, { type: "tick" }, state.endsAt!)).toMatchObject({
      phase: "finished",
      winnerId: null,
      endReason: "timeout",
    });
  });

  it("does nothing while waiting", () => {
    const state = waiting();
    expect(reduce(state, { type: "tick" }, T0 + MATCH_DURATION_MS * 10)).toBe(state);
  });
});

describe("progress", () => {
  type ProgressEvent = Extract<MatchEvent, { type: "progress" }>;
  const progress = (passed: number, accepted = false, total = 5): ProgressEvent => ({
    type: "progress",
    playerId: "a",
    passed,
    total,
    accepted,
  });

  it("records passed/total for the player", () => {
    const state = reduce(active(), progress(3), T0);
    expect(player(state, "a")).toMatchObject({ passed: 3, total: 5 });
    expect(player(state, "b")).toMatchObject({ passed: 0, total: 0 });
  });

  it("never lowers a player's best passed count", () => {
    const state = apply(active(), [progress(4), progress(2)]);
    expect(player(state, "a")?.passed).toBe(4);
  });

  it("keeps passed and total from the same result", () => {
    const state = apply(active(), [progress(4, false, 5), progress(1, false, 2)]);
    expect(player(state, "a")).toMatchObject({ passed: 4, total: 5 });
  });

  it("finishes with the player as winner when accepted", () => {
    const state = reduce(active(), progress(5, true), T0 + COUNTDOWN_MS + 1);
    expect(state).toMatchObject({ phase: "finished", winnerId: "a", endReason: "solved" });
  });

  it("times the match out instead of awarding a win after endsAt", () => {
    const start = active();
    const state = reduce(start, progress(5, true), start.endsAt! + 1);
    expect(state).toMatchObject({ phase: "finished", winnerId: null, endReason: "timeout" });
  });

  it("treats exactly endsAt as time up, the same as tick", () => {
    const start = active();
    expect(reduce(start, progress(5, true), start.endsAt!)).toEqual(
      reduce(start, { type: "tick" }, start.endsAt!),
    );
  });

  it("still awards a win just before endsAt", () => {
    const start = active();
    const state = reduce(start, progress(5, true), start.endsAt! - 1);
    expect(state).toMatchObject({ phase: "finished", winnerId: "a", endReason: "solved" });
  });

  it("is ignored outside the active phase", () => {
    const state = countdown();
    expect(reduce(state, progress(5, true), T0)).toBe(state);
  });

  it("ignores unknown players", () => {
    const state = active();
    expect(reduce(state, { ...progress(5, true), playerId: "zzz" }, T0)).toBe(state);
  });
});

describe("forfeit", () => {
  it("awards the win to the other player during an active match", () => {
    const state = reduce(active(), { type: "forfeit", playerId: "a" }, T0);
    expect(state).toMatchObject({ phase: "finished", winnerId: "b", endReason: "forfeit" });
  });

  it("is allowed during the countdown", () => {
    const state = reduce(countdown(), { type: "forfeit", playerId: "b" }, T0);
    expect(state).toMatchObject({ phase: "finished", winnerId: "a", endReason: "forfeit" });
  });

  it("is ignored while waiting", () => {
    const state = waiting();
    expect(reduce(state, { type: "forfeit", playerId: "a" }, T0)).toBe(state);
  });

  it("ignores unknown players", () => {
    const state = active();
    expect(reduce(state, { type: "forfeit", playerId: "zzz" }, T0)).toBe(state);
  });
});

describe("finished matches", () => {
  it("ignores every event once finished", () => {
    const done = reduce(active(), { type: "forfeit", playerId: "a" }, T0);
    const events: MatchEvent[] = [
      { type: "join", playerId: "c", name: "Carol" },
      { type: "ready", playerId: "a" },
      { type: "disconnect", playerId: "a" },
      { type: "reconnect", playerId: "a" },
      { type: "progress", playerId: "a", passed: 5, total: 5, accepted: true },
      { type: "forfeit", playerId: "b" },
      { type: "tick" },
    ];
    for (const event of events) {
      expect(reduce(done, event, done.endsAt! + 1)).toBe(done);
    }
  });
});

describe("immutability", () => {
  it("does not mutate the input state", () => {
    const state = active();
    const snapshot = structuredClone(state);
    apply(state, [
      { type: "progress", playerId: "a", passed: 2, total: 5, accepted: false },
      { type: "disconnect", playerId: "b" },
      { type: "forfeit", playerId: "a" },
    ]);
    expect(state).toEqual(snapshot);
  });
});

describe("seat (queue-made matches)", () => {
  const seated = (now = T0) =>
    reduce(initialState(), { type: "seat", players: [{ id: "a", name: "Alice" }, { id: "b", name: "Bob" }] }, now);

  it("adds both players ready but not yet arrived, with a deadline", () => {
    const state = seated();
    expect(state.phase).toBe("waiting");
    expect(state.arriveBy).toBe(T0 + ARRIVAL_MS);
    expect(state.players.map((p) => [p.id, p.ready, p.connected])).toEqual([
      ["a", true, false],
      ["b", true, false],
    ]);
  });

  it("only seats an empty match, and never one player twice", () => {
    const lobby = reduce(initialState(), { type: "join", playerId: "c", name: "Carol" }, T0);
    const event: MatchEvent = { type: "seat", players: [{ id: "a", name: "A" }, { id: "b", name: "B" }] };
    expect(reduce(lobby, event, T0)).toBe(lobby);
    const empty = initialState();
    expect(reduce(empty, { type: "seat", players: [{ id: "a", name: "A" }, { id: "a", name: "A" }] }, T0)).toBe(empty);
  });

  it("waits for the second arrival, then starts the countdown", () => {
    const one = reduce(seated(), { type: "reconnect", playerId: "a" }, T0 + 1_000);
    expect(one.phase).toBe("waiting");
    const both = reduce(one, { type: "reconnect", playerId: "b" }, T0 + 2_000);
    expect(both).toMatchObject({ phase: "countdown", startsAt: T0 + 2_000 + COUNTDOWN_MS });
    expect(both.endsAt).toBe(T0 + 2_000 + COUNTDOWN_MS + MATCH_DURATION_MS);
  });

  it("ignores ready: seated players already are", () => {
    const state = seated();
    expect(reduce(state, { type: "ready", playerId: "a" }, T0)).toBe(state);
  });

  it("keeps the seat of someone who leaves before the start", () => {
    const left = apply(seated(), [
      { type: "reconnect", playerId: "a" },
      { type: "disconnect", playerId: "a" },
    ]);
    expect(player(left, "a")).toMatchObject({ connected: false, forfeitsAt: null });
    expect(left.players).toHaveLength(2);
  });

  it("ends unrated as a no-show if someone hasn't arrived by the deadline", () => {
    const one = reduce(seated(), { type: "reconnect", playerId: "a" }, T0);
    expect(reduce(one, { type: "tick" }, T0 + ARRIVAL_MS - 1)).toBe(one);
    expect(reduce(one, { type: "tick" }, T0 + ARRIVAL_MS)).toMatchObject({
      phase: "finished",
      winnerId: null,
      endReason: "no_show",
    });
  });

  it("doesn't end a match whose players both arrived", () => {
    const started = apply(seated(), [
      { type: "reconnect", playerId: "a" },
      { type: "reconnect", playerId: "b" },
    ]);
    // By the deadline the countdown is over: the tick starts the match instead of ending it.
    expect(reduce(started, { type: "tick" }, T0 + ARRIVAL_MS)).toMatchObject({ phase: "active", endReason: null });
  });
});
