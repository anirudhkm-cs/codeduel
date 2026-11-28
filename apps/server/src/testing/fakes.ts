/** In-memory stand-ins for Postgres, Redis and the sandbox, shared by tests. */
import type { JudgeResult } from "../judge/judge.js";
import type { Executor, TestCase } from "../judge/types.js";
import { generateInviteCode } from "../matches/inviteCode.js";
import type { MatchRecord, MatchRepository } from "../matches/repository.js";
import type { MatchState } from "../matches/state.js";
import type { Problem, ProblemRepository } from "../problems/repository.js";
import { newRatings } from "../ratings/elo.js";
import type { SubmissionQueue } from "../submissions/queue.js";
import type { NewSubmission, Submission, SubmissionRepository } from "../submissions/repository.js";
import type { MatchGate } from "../submissions/routes.js";
import type {
  GithubProfile,
  HistoryCursor,
  MatchHistoryEntry,
  RatedMatch,
  UserProfile,
  UserRecord,
  UserRepository,
} from "../users/repository.js";

/** A gate with no live matches, for tests that don't submit to one. */
export const noMatches: MatchGate = {
  playerIn: () => undefined,
  submissionTarget: () => ({ error: "Match not found", status: 404 }),
  submissionQueued: () => {},
  submissionDropped: () => {},
};

export const problem: Problem = {
  id: 1,
  slug: "a-plus-b",
  title: "A + B",
  difficulty: "easy",
  statementMd: "Add.",
  timeLimitMs: 1000,
  memoryLimitKb: 256000,
};

export const tests: TestCase[] = [
  { ordinal: 1, input: "1 2\n", expectedOutput: "3\n", isSample: true },
  { ordinal: 2, input: "40 2\n", expectedOutput: "42\n", isSample: false },
];

export const problems: ProblemRepository = {
  list: async () => [problem],
  getBySlug: async (slug) => (slug === problem.slug ? problem : null),
  getById: async (id) => (id === problem.id ? problem : null),
  random: async () => problem,
  getTests: async (_id, { samplesOnly }) => (samplesOnly ? tests.filter((t) => t.isSample) : tests),
};

/** "Runs" the program by summing the two input numbers; source "wrong" prints 0, "crash" throws. */
export const executor: Executor = {
  name: "fake",
  runBatch: async (_l, source, inputs) => {
    if (source === "crash") throw new Error("sandbox unreachable");
    return inputs.map((input) => {
      const [a, b] = input.trim().split(" ").map(Number);
      const stdout = source === "wrong" ? "0" : String(a! + b!);
      return { status: "ok", stdout, stderr: "", timeMs: 5, memoryKb: null };
    });
  },
};

export class MemorySubmissionRepository implements SubmissionRepository {
  readonly rows = new Map<string, Submission>();
  private nextId = 1;

  async create(s: NewSubmission): Promise<{ id: string; createdAt: Date }> {
    const id = `00000000-0000-4000-8000-${String(this.nextId++).padStart(12, "0")}`;
    const createdAt = new Date();
    this.rows.set(id, {
      ...s,
      id,
      matchId: s.matchId ?? null,
      playerId: s.playerId ?? null,
      status: "queued",
      result: null,
      error: null,
      createdAt,
    });
    return { id, createdAt };
  }

  async get(id: string): Promise<Submission | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async markRunning(id: string): Promise<void> {
    this.update(id, { status: "running" });
  }

  async complete(id: string, result: JudgeResult): Promise<void> {
    this.update(id, { status: "done", result, error: null });
  }

  async fail(id: string, error: string): Promise<void> {
    this.update(id, { status: "failed", error });
  }

  private update(id: string, patch: Partial<Submission>) {
    const row = this.rows.get(id);
    if (row) this.rows.set(id, { ...row, ...patch });
  }
}

export class MemoryMatchRepository implements MatchRepository {
  readonly rows = new Map<string, MatchRecord>(); // keyed by match id
  readonly players = new Map<string, Map<string, string>>(); // matchId -> (playerId -> name)
  private nextId = 1;

  async create(problemId: number): Promise<MatchRecord> {
    const id = `00000000-0000-4000-8000-${String(this.nextId++).padStart(12, "0")}`;
    const record: MatchRecord = {
      id,
      inviteCode: generateInviteCode(),
      problemId,
      phase: "waiting",
      startsAt: null,
      endsAt: null,
      winnerId: null,
      endReason: null,
      createdAt: new Date(),
    };
    this.rows.set(id, record);
    this.players.set(id, new Map());
    return { ...record };
  }

  async getByCode(code: string): Promise<MatchRecord | null> {
    const normalized = code.trim().toUpperCase();
    for (const row of this.rows.values()) {
      if (row.inviteCode === normalized) return { ...row };
    }
    return null;
  }

  async addPlayer(matchId: string, playerId: string, name: string): Promise<void> {
    const players = this.players.get(matchId);
    if (!players) throw new Error(`No match ${matchId}`);
    if (players.has(playerId)) return;
    players.set(playerId, name);
  }

  async saveState(matchId: string, state: MatchState): Promise<void> {
    const row = this.rows.get(matchId);
    if (!row) return;
    this.rows.set(matchId, {
      ...row,
      phase: state.phase,
      startsAt: state.startsAt === null ? null : new Date(state.startsAt),
      endsAt: state.endsAt === null ? null : new Date(state.endsAt),
      winnerId: state.winnerId,
      endReason: state.endReason,
    });
  }

  async abortUnfinished(): Promise<number> {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (row.phase === "finished") continue;
      this.rows.set(id, { ...row, phase: "finished", endReason: "aborted", winnerId: null });
      count++;
    }
    return count;
  }
}

/** Records enqueued ids; tests decide when (and whether) they get processed. */
export class ManualQueue implements SubmissionQueue {
  readonly ids: string[] = [];
  failWith: Error | null = null;

  async enqueue(submissionId: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.ids.push(submissionId);
  }

  async close(): Promise<void> {}
}

export class MemoryUserRepository implements UserRepository {
  readonly users = new Map<string, UserRecord>(); // keyed by user id
  readonly sessions = new Map<string, { userId: string; expiresAt: Date }>(); // tokenHash -> session
  readonly links = new Map<string, string>(); // playerId -> userId
  /** `${matchId}:${playerId}` -> rating before/after, like match_players' rating columns. */
  readonly ratedSeats = new Map<string, { before: number; after: number }>();
  /** userId -> their match history; tests fill it directly (the real one is a SQL join). */
  readonly history = new Map<string, MatchHistoryEntry[]>();
  private nextId = 1;

  async upsertFromGithub(p: GithubProfile): Promise<UserRecord> {
    // Same rule as Postgres: park the login on anyone else who still holds it after a rename.
    for (const user of this.users.values()) {
      if (user.githubId !== p.githubId && user.login.toLowerCase() === p.login.toLowerCase()) {
        user.login = `${user.login}~${user.githubId}`;
      }
    }
    for (const user of this.users.values()) {
      if (user.githubId === p.githubId) {
        Object.assign(user, { login: p.login, name: p.name, avatarUrl: p.avatarUrl });
        this.links.set(`u_${user.id}`, user.id);
        return { ...user };
      }
    }
    const id = `00000000-0000-4000-9000-${String(this.nextId++).padStart(12, "0")}`;
    const user: UserRecord = { id, ...p, rating: 1200, createdAt: new Date() };
    this.users.set(id, user);
    this.links.set(`u_${id}`, id); // like Postgres: every user owns their u_ seat
    return { ...user };
  }

  async getById(id: string): Promise<UserRecord | null> {
    const user = this.users.get(id);
    return user ? { ...user } : null;
  }

  async createSession(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    this.sessions.set(tokenHash, { userId, expiresAt });
  }

  async getBySession(tokenHash: string): Promise<UserRecord | null> {
    const session = this.sessions.get(tokenHash);
    if (!session || session.expiresAt.getTime() <= Date.now()) return null;
    return this.getById(session.userId);
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }

  async linkPlayer(playerId: string, userId: string): Promise<string> {
    if (!this.links.has(playerId)) this.links.set(playerId, userId);
    return this.links.get(playerId)!;
  }

  async usersForPlayers(playerIds: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const id of playerIds) {
      const userId = this.links.get(id);
      if (userId) found.set(id, userId);
    }
    return found;
  }

  async leaderboard(limit: number): Promise<UserProfile[]> {
    return [...this.users.values()]
      .map((u) => ({ ...u, ratedMatches: this.ratedMatchCount(u.id) }))
      .filter((u) => u.ratedMatches > 0)
      .sort((a, b) => b.rating - a.rating || a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }

  /** Distinct matches with a rated seat belonging to this user, like the SQL count. */
  private ratedMatchCount(userId: string): number {
    const matchIds = new Set<string>();
    for (const key of this.ratedSeats.keys()) {
      const [matchId, playerId] = key.split(":") as [string, string];
      if (this.links.get(playerId) === userId) matchIds.add(matchId);
    }
    return matchIds.size;
  }

  async applyRatings({ matchId, a, b, scoreA }: RatedMatch): Promise<boolean> {
    const ua = this.users.get(a.userId);
    const ub = this.users.get(b.userId);
    if (!ua || !ub) throw new Error(`applyRatings: user not found (${a.userId}, ${b.userId})`);
    const keyA = `${matchId}:${a.playerId}`;
    const keyB = `${matchId}:${b.playerId}`;
    if (this.ratedSeats.has(keyA) || this.ratedSeats.has(keyB)) return false; // rated once
    const next = newRatings(ua.rating, ub.rating, scoreA);
    this.ratedSeats.set(keyA, { before: ua.rating, after: next.a });
    this.ratedSeats.set(keyB, { before: ub.rating, after: next.b });
    ua.rating = next.a;
    ub.rating = next.b;
    return true;
  }

  async getProfileByLogin(login: string): Promise<UserProfile | null> {
    const user = [...this.users.values()].find((u) => u.login.toLowerCase() === login.toLowerCase());
    return user ? { ...user, ratedMatches: this.ratedMatchCount(user.id) } : null;
  }

  async matchHistory(
    userId: string,
    { limit, before }: { limit: number; before?: HistoryCursor },
  ): Promise<MatchHistoryEntry[]> {
    // Same order and cursor rule as Postgres: newest first, ties broken by id.
    const newestFirst = (x: { endedAt: string; id: string }, y: { endedAt: string; id: string }) =>
      y.endedAt.localeCompare(x.endedAt) || y.id.localeCompare(x.id);
    return (this.history.get(userId) ?? [])
      .filter((e) => !before || newestFirst({ endedAt: e.endedAt, id: e.matchId }, before) > 0)
      .sort((x, y) => newestFirst({ endedAt: x.endedAt, id: x.matchId }, { endedAt: y.endedAt, id: y.matchId }))
      .slice(0, limit);
  }
}
