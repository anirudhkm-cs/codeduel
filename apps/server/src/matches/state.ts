export type MatchPhase = "waiting" | "countdown" | "active" | "finished";

export const COUNTDOWN_MS = 5_000;
export const MATCH_DURATION_MS = 15 * 60_000;
/** How long a player who dropped mid-match has to come back before they forfeit. */
export const RECONNECT_GRACE_MS = 30_000;
/** How long players seated by the queue have to open the room. */
export const ARRIVAL_MS = 15_000;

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
  /** Seated by the queue: both must connect by then, or it's a no-show. Null for invite-code matches. */
  arriveBy: number | null;
  winnerId: string | null;
  endReason: "solved" | "timeout" | "forfeit" | "no_show" | "aborted" | null;
}

export type MatchEvent =
  | { type: "join"; playerId: string; name: string }
  | { type: "seat"; players: [{ id: string; name: string }, { id: string; name: string }] }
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
    arriveBy: null,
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
      // Invite-code players who left while waiting were removed and must "join" again;
      // seated players keep their seat, so reconnecting is how they arrive.
      if (!hasPlayer(state, event.playerId)) return state;
      const next = updatePlayer(state, event.playerId, { connected: true, forfeitsAt: null });
      if (next.phase === "waiting" && next.arriveBy !== null && next.players.every((p) => p.connected)) {
        return startCountdown(next, now);
      }
      return next;
    }

    case "ready": {
      if (state.phase !== "waiting") return state;
      if (state.arriveBy !== null) return state; // seated: already ready, starts on arrival
      if (!hasPlayer(state, event.playerId)) return state;
      const next = updatePlayer(state, event.playerId, { ready: true });
      if (next.players.length === 2 && next.players.every((p) => p.ready)) {
        return startCountdown(next, now);
      }
      return next;
    }

    case "disconnect": {
      if (!hasPlayer(state, event.playerId)) return state;
      if (state.phase === "waiting") {
        // Seated players keep their seat until arriveBy; invite-code lobbies drop the player.
        if (state.arriveBy !== null) {
          return updatePlayer(state, event.playerId, { connected: false });
        }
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
      if (
        state.phase === "waiting" &&
        state.arriveBy !== null &&
        now >= state.arriveBy &&
        state.players.some((p) => !p.connected)
      ) {
        return { ...state, phase: "finished", winnerId: null, endReason: "no_show" };
      }
      if (state.phase === "countdown" && state.startsAt !== null && now >= state.startsAt) {
        return { ...state, phase: "active" };
      }
      if (state.phase === "active" && isTimeUp(state, now)) return timedOut(state);
      return state;
    }

    case "seat": {
      if (state.phase !== "waiting" || state.players.length !== 0) return state;
      const [a, b] = event.players;
      if (a.id === b.id) return state;

      const seated = (p: { id: string; name: string }): PlayerState => ({
        id: p.id,
        name: p.name,
        ready: true,
        connected: false,
        forfeitsAt: null,
        passed: 0,
        total: 0,
      });
      return { ...state, players: [seated(a), seated(b)], arriveBy: now + ARRIVAL_MS };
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

function startCountdown(state: MatchState, now: number): MatchState {
  const startsAt = now + COUNTDOWN_MS;
  return { ...state, phase: "countdown", startsAt, endsAt: startsAt + MATCH_DURATION_MS };
}
