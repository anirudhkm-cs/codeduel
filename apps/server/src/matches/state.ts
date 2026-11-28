export type MatchPhase = "waiting" | "countdown" | "active" | "finished";

export const COUNTDOWN_MS = 5_000;
export const MATCH_DURATION_MS = 15 * 60_000;
/** How long a player who dropped mid-match has to come back before they forfeit. */
export const RECONNECT_GRACE_MS = 30_000;

export interface PlayerState {
  id: string;
  name: string;
  ready: boolean;
  connected: boolean;
  /** When a disconnected player forfeits (server clock); null while connected. */
  forfeitsAt: number | null;
  /** Best result so far; passed and total always come from the same submission. */
  passed: number;
  total: number;
}

export interface MatchState {
  phase: MatchPhase;
  players: PlayerState[];
  startsAt: number | null;
  endsAt: number | null;
  winnerId: string | null;
  endReason: "solved" | "timeout" | "forfeit" | null;
}

export type MatchEvent =
  | { type: "join"; playerId: string; name: string }
  | { type: "ready"; playerId: string }
  | { type: "disconnect"; playerId: string }
  | { type: "reconnect"; playerId: string }
  | { type: "progress"; playerId: string; passed: number; total: number; accepted: boolean }
  | { type: "forfeit"; playerId: string }
  | { type: "tick" };

export function initialState(): MatchState {
  return {
    phase: "waiting",
    players: [],
    startsAt: null,
    endsAt: null,
    winnerId: null,
    endReason: null,
  };
}

/**
 * Pure match rules: the next state after one event at time `now`.
 * Invalid or late events return the same state object, so callers can
 * broadcast only when `next !== state`.
 */
export function reduce(state: MatchState, event: MatchEvent, now: number): MatchState {
  if (state.phase === "finished") return state;

  switch (event.type) {
    case "join": {
      if (state.phase !== "waiting") return state;
      if (state.players.length >= 2) return state;
      if (hasPlayer(state, event.playerId)) return state;

      const player: PlayerState = {
        id: event.playerId,
        name: event.name,
        ready: false,
        connected: true,
        forfeitsAt: null,
        passed: 0,
        total: 0,
      };
      return { ...state, players: [...state.players, player] };
    }

    case "reconnect": {
      // Players who left while waiting were removed, so they must send "join" again.
      if (!hasPlayer(state, event.playerId)) return state;
      return updatePlayer(state, event.playerId, { connected: true, forfeitsAt: null });
    }

    case "ready": {
      if (state.phase !== "waiting") return state;
      if (!hasPlayer(state, event.playerId)) return state;
      const next = updatePlayer(state, event.playerId, { ready: true });
      if (next.players.length === 2 && next.players.every((p) => p.ready)) {
        const startsAt = now + COUNTDOWN_MS;
        return { ...next, phase: "countdown", startsAt, endsAt: startsAt + MATCH_DURATION_MS };
      }
      return next;
    }

    case "disconnect": {
      if (!hasPlayer(state, event.playerId)) return state;
      // Nobody should wait in a lobby for a player who already left.
      if (state.phase === "waiting") {
        return { ...state, players: state.players.filter((p) => p.id !== event.playerId) };
      }
      // The deadline is shown to both players; sending the "forfeit" when it passes
      // is the caller's job (a timer).
      return updatePlayer(state, event.playerId, {
        connected: false,
        forfeitsAt: now + RECONNECT_GRACE_MS,
      });
    }

    case "progress": {
      if (state.phase !== "active") return state;
      const current = state.players.find((p) => p.id === event.playerId);
      if (!current) return state;

      // Results that land after the time limit end the match instead of counting.
      if (isTimeUp(state, now)) return timedOut(state);

      const next =
        event.passed > current.passed
          ? updatePlayer(state, event.playerId, { passed: event.passed, total: event.total })
          : state;
      if (event.accepted) {
        return { ...next, phase: "finished", winnerId: event.playerId, endReason: "solved" };
      }
      return next;
    }

    case "forfeit": {
      if (state.phase !== "countdown" && state.phase !== "active") return state;
      if (!hasPlayer(state, event.playerId)) return state;
      const other = state.players.find((p) => p.id !== event.playerId);
      return { ...state, phase: "finished", winnerId: other?.id ?? null, endReason: "forfeit" };
    }

    case "tick": {
      if (state.phase === "countdown" && state.startsAt !== null && now >= state.startsAt) {
        return { ...state, phase: "active" };
      }
      if (state.phase === "active" && isTimeUp(state, now)) return timedOut(state);
      return state;
    }
  }
}

function isTimeUp(state: MatchState, now: number): boolean {
  return state.endsAt !== null && now >= state.endsAt;
}

function timedOut(state: MatchState): MatchState {
  return { ...state, phase: "finished", winnerId: null, endReason: "timeout" };
}

function hasPlayer(state: MatchState, id: string): boolean {
  return state.players.some((p) => p.id === id);
}

function updatePlayer(state: MatchState, id: string, change: Partial<PlayerState>): MatchState {
  return { ...state, players: state.players.map((p) => (p.id === id ? { ...p, ...change } : p)) };
}
