import type { MatchRecord, MatchRepository } from "./repository.js";
import { initialState, reduce, RECONNECT_GRACE_MS, type MatchEvent, type MatchState } from "./state.js";

export { RECONNECT_GRACE_MS };
export const FINISHED_CLEANUP_MS = 60_000;
export const JUDGE_GRACE_MS = 15_000;

export interface MatchView {
  code: string;
  state: MatchState;
  serverNow: number;
}

export interface ManagerDeps {
  matches: MatchRepository;
  now?: () => number;
  onChange: (view: MatchView) => void;
  onFinished?: (match: MatchRecord, state: MatchState) => void | Promise<void>;
}

export type SubmissionTarget =
  | { matchId: string; problemId: number }
  | { error: string; status: 404 | 403 | 409 };

export interface MatchResult {
  passed: number;
  total: number;
  accepted: boolean;
}

interface LiveMatch {
  record: MatchRecord;
  state: MatchState;
  timer?: NodeJS.Timeout;
  graceTimers: Map<string, NodeJS.Timeout>;
  pending: Map<string, number>;
}

export class MatchManager {
  private readonly live = new Map<string, LiveMatch>();

  constructor(private readonly deps: ManagerDeps) {}

  async join(code: string, playerId: string, name: string): Promise<MatchView | { error: string }> {
    const key = code.trim().toUpperCase();
    let match = this.live.get(key);

    if (!match) {
      const record = await this.deps.matches.getByCode(key);
      if (!record) return { error: "Match not found" };
      if (record.endReason === "aborted") {
        return { error: "Match interrupted: the server restarted. No rating change." };
      }
      if (record.phase !== "waiting") return { error: "Match is no longer available" };
      match = this.live.get(key);
      if (!match) {
        match = { record, state: initialState(), graceTimers: new Map(), pending: new Map() };
        this.live.set(record.inviteCode, match);
      }
    }

    if (match.state.players.some((p) => p.id === playerId)) {
      clearTimeout(match.graceTimers.get(playerId));
      match.graceTimers.delete(playerId);
      this.dispatch(match, { type: "reconnect", playerId });
      return this.view(match);
    }

    this.dispatch(match, { type: "join", playerId, name });
    if (!match.state.players.some((p) => p.id === playerId)) {
      return { error: match.state.phase === "waiting" ? "Match is full" : "Match already started" };
    }
    try {
      await this.deps.matches.addPlayer(match.record.id, playerId, name);
    } catch (err) {
      this.dispatch(match, { type: "disconnect", playerId });
      throw err;
    }
    return this.view(match);
  }

  async seat(
    code: string,
    a: { id: string; name: string },
    b: { id: string; name: string },
  ): Promise<MatchView | { error: string }> {
    const key = code.trim().toUpperCase();
    if (this.live.has(key)) return { error: "Match is already live" };

    const record = await this.deps.matches.getByCode(key);
    if (!record) return { error: "Match not found" };
    if (record.phase !== "waiting") return { error: "Match is no longer available" };
    // Check again: someone may have made it live while we were awaiting.
    if (this.live.has(key)) return { error: "Match is already live" };

    const match: LiveMatch = { record, state: initialState(), graceTimers: new Map(), pending: new Map() };
    this.live.set(record.inviteCode, match);

    this.dispatch(match, { type: "seat", players: [a, b] });
    if (match.state.players.length !== 2) {
      // The reducer said no (for example, a.id === b.id).
      this.unseat(match);
      return { error: "Could not seat players" };
    }

    try {
      await this.deps.matches.addPlayer(record.id, a.id, a.name);
      await this.deps.matches.addPlayer(record.id, b.id, b.name);
    } catch (err) {
      this.unseat(match);
      throw err;
    }
    return this.view(match);
  }

  ready(code: string, playerId: string): void {
    const match = this.find(code);
    if (match) this.dispatch(match, { type: "ready", playerId });
  }

  forfeit(code: string, playerId: string): void {
    const match = this.find(code);
    if (match) this.dispatch(match, { type: "forfeit", playerId });
  }

  disconnect(code: string, playerId: string): void {
    const match = this.find(code);
    if (!match) return;

    this.dispatch(match, { type: "disconnect", playerId });

    if (match.state.phase === "waiting") return;
    const player = match.state.players.find((p) => p.id === playerId);
    if (!player || player.connected) return;

    clearTimeout(match.graceTimers.get(playerId));
    match.graceTimers.set(
      playerId,
      setTimeout(() => {
        match.graceTimers.delete(playerId);
        this.dispatch(match, { type: "forfeit", playerId });
      }, RECONNECT_GRACE_MS),
    );
  }

  private find(code: string): LiveMatch | undefined {
    return this.live.get(code.trim().toUpperCase());
  }

  playerIn(code: string, ids: readonly string[]): string | undefined {
    return this.find(code)?.state.players.find((p) => ids.includes(p.id))?.id;
  }

  submissionTarget(code: string, playerId: string): SubmissionTarget {
    const match = this.find(code);
    if (!match) return { error: "Match not found", status: 404 };
    if (!match.state.players.some((p) => p.id === playerId)) {
      return { error: "You are not in this match", status: 403 };
    }
    const { phase, endsAt } = match.state;
    if (phase !== "active" || (endsAt !== null && this.now() >= endsAt)) {
      return { error: "The match is not in progress", status: 409 };
    }
    return { matchId: match.record.id, problemId: match.record.problemId };
  }

  submissionQueued(matchId: string, submissionId: string): void {
    const match = this.findById(matchId);
    if (!match || match.state.phase !== "active") return;
    const { endsAt } = match.state;
    const now = this.now();
    if (endsAt !== null && now >= endsAt) return;
    match.pending.set(submissionId, now);
  }

  submissionDropped(matchId: string, submissionId: string): void {
    const match = this.findById(matchId);
    if (!match) return;
    match.pending.delete(submissionId);
    if (!this.waitingForResults(match)) this.dispatch(match, { type: "tick" });
  }

  recordResult(matchId: string, playerId: string, result: MatchResult | null, submissionId?: string): void {
    const match = this.findById(matchId);
    if (!match) return;

    const queuedAt = submissionId === undefined ? undefined : match.pending.get(submissionId);
    if (submissionId !== undefined) match.pending.delete(submissionId);

    const { endsAt } = match.state;
    const late = queuedAt === undefined && endsAt !== null && this.now() >= endsAt;
    if (result && !late) this.dispatch(match, { type: "progress", playerId, ...result }, queuedAt ?? this.now());
    if (!this.waitingForResults(match)) this.dispatch(match, { type: "tick" });
  }

  unfinishedMatchFor(ids: readonly string[]): string | undefined {
    for (const [code, match] of this.live) {
      if (match.state.phase !== "finished" && match.state.players.some((p) => ids.includes(p.id))) {
        return code;
      }
    }
    return undefined;
  }

  private dispatch(match: LiveMatch, event: MatchEvent, at = this.now()): void {
    const prev = match.state;
    const next = reduce(prev, event, at);
    if (next === prev) return;

    match.state = next;
    this.deps.onChange(this.view(match));

    if (next.phase !== prev.phase) {
      this.deps.matches
        .saveState(match.record.id, next)
        .then(() => {
          if (next.phase === "finished") return this.deps.onFinished?.(match.record, next);
        })
        .catch((err) => {
          console.error(`saveState/onFinished failed for match ${match.record.id}`, err);
        });
    }

    clearTimeout(match.timer);
    match.timer = undefined;

    if (next.phase === "waiting" && next.arriveBy !== null) {
      this.scheduleTick(match, next.arriveBy);
    } else if (next.phase === "countdown" && next.startsAt !== null) {
      this.scheduleTick(match, next.startsAt);
    } else if (next.phase === "active" && next.endsAt !== null) {
      this.scheduleTick(match, next.endsAt);
    } else if (next.phase === "finished") {
      for (const t of match.graceTimers.values()) clearTimeout(t);
      match.graceTimers.clear();
      setTimeout(() => {
        if (this.live.get(match.record.inviteCode) === match) this.live.delete(match.record.inviteCode);
      }, FINISHED_CLEANUP_MS);
    }
  }

  private scheduleTick(match: LiveMatch, target: number): void {
    match.timer = setTimeout(
      () => {
        if (this.waitingForResults(match)) {
          this.scheduleTick(match, match.state.endsAt! + JUDGE_GRACE_MS);
          return;
        }
        const before = match.state;
        this.dispatch(match, { type: "tick" });
        if (match.state === before) this.scheduleTick(match, target);
      },
      Math.max(0, target - this.now()),
    );
  }

  private waitingForResults(match: LiveMatch): boolean {
    const { phase, endsAt } = match.state;
    return (
      phase === "active" &&
      endsAt !== null &&
      this.now() >= endsAt &&
      match.pending.size > 0 &&
      this.now() < endsAt + JUDGE_GRACE_MS
    );
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private view(match: LiveMatch): MatchView {
    return { code: match.record.inviteCode, state: match.state, serverNow: this.now() };
  }

  private findById(matchId: string): LiveMatch | undefined {
    for (const match of this.live.values()) if (match.record.id === matchId) return match;
    return undefined;
  }

  private unseat(match: LiveMatch): void {
    clearTimeout(match.timer);
    match.timer = undefined;
    if (this.live.get(match.record.inviteCode) === match) this.live.delete(match.record.inviteCode);
  }
}
