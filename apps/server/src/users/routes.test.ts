import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { userPlayerId } from "../auth/identity.js";
import { LocalSubmissionUpdates } from "../submissions/updates.js";
import {
  ManualQueue,
  MemoryMatchRepository,
  MemorySubmissionRepository,
  MemoryUserRepository,
  noMatches,
  problems,
} from "../testing/fakes.js";
import type { MatchHistoryEntry, UserRecord } from "./repository.js";

function setup() {
  const users = new MemoryUserRepository();
  const app = createApp({
    problems,
    matches: new MemoryMatchRepository(),
    matchGate: noMatches,
    submissions: new MemorySubmissionRepository(),
    queue: new ManualQueue(),
    updates: new LocalSubmissionUpdates(),
    users,
    executorName: "fake",
  });
  return { app, users };
}

const entry = (i: number, endedAt: Date): MatchHistoryEntry => ({
  matchId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  endedAt: endedAt.toISOString(),
  problemSlug: "a-plus-b",
  problemTitle: "A + B",
  opponentName: "Bob",
  opponentLogin: null,
  result: "won",
  reason: "solved",
  ratingChange: null,
});

describe("GET /api/users/:login", () => {
  it("returns the public profile, looked up case-insensitively", async () => {
    const { app, users } = setup();
    await users.upsertFromGithub({ githubId: 1, login: "Alice", name: "Alice A", avatarUrl: null });
    const res = await request(app).get("/api/users/alice");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ login: "Alice", name: "Alice A", avatarUrl: null, rating: 1200, ratedMatches: 0 });
  });

  it("404s for an unknown login", async () => {
    expect((await request(setup().app).get("/api/users/nobody")).status).toBe(404);
  });
});

describe("GET /api/users/:login/matches", () => {
  it("404s for an unknown login", async () => {
    const res = await request(setup().app).get("/api/users/nobody/matches");
    expect(res.status).toBe(404);
  });

  it("400s for a malformed cursor", async () => {
    const { app, users } = setup();
    await users.upsertFromGithub({ githubId: 1, login: "alice", name: null, avatarUrl: null });
    const res = await request(app).get("/api/users/alice/matches").query({ before: "garbage" });
    expect(res.status).toBe(400);
  });

  it("pages through every match once, then returns a null cursor", async () => {
    const { app, users } = setup();
    const alice = await users.upsertFromGithub({ githubId: 1, login: "alice", name: null, avatarUrl: null });
    // 25 matches; many share a timestamp so the tiebreaker is exercised at the page boundary.
    users.history.set(
      alice.id,
      Array.from({ length: 25 }, (_, i) => entry(i, new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 5))))),
    );

    const first = await request(app).get("/api/users/alice/matches");
    expect(first.body.matches).toHaveLength(20);
    expect(first.body.nextCursor).toEqual(expect.any(String));

    const second = await request(app).get("/api/users/alice/matches").query({ before: first.body.nextCursor });
    expect(second.body.matches).toHaveLength(5);
    expect(second.body.nextCursor).toBeNull();

    const ids = [...first.body.matches, ...second.body.matches].map((m: MatchHistoryEntry) => m.matchId);
    expect(new Set(ids).size).toBe(25);
  });
});

describe("GET /api/leaderboard", () => {
  let nextGithubId = 1;

  /** A signed-in user, with their own player id linked as sign-in does. */
  async function makeUser(users: MemoryUserRepository, login: string) {
    const user = await users.upsertFromGithub({ githubId: nextGithubId++, login, name: null, avatarUrl: null });
    await users.linkPlayer(userPlayerId(user.id), user.id);
    return user;
  }

  /** One rated match between two users, the way a finished duel records it. */
  async function playRated(users: MemoryUserRepository, winner: UserRecord, loser: UserRecord) {
    await users.applyRatings({
      matchId: `m-${winner.id}-${loser.id}`,
      a: { playerId: userPlayerId(winner.id), userId: winner.id },
      b: { playerId: userPlayerId(loser.id), userId: loser.id },
      scoreA: 1,
    });
  }

  it("lists only users with rated matches, ranked by rating, public fields only", async () => {
    const { app, users } = setup();
    // Alice beats Bob in a rated match; Carol signs in but never plays.
    const alice = await makeUser(users, "alice");
    const bob = await makeUser(users, "bob");
    await makeUser(users, "carol");
    await playRated(users, alice, bob);

    const res = await request(app).get("/api/leaderboard");

    expect(res.status).toBe(200);
    expect(res.body.map((r: { login: string }) => r.login)).toEqual(["alice", "bob"]); // no carol
    expect(res.body[0]).toMatchObject({ rank: 1, login: "alice", ratedMatches: 1 });
    expect(res.body[1]).toMatchObject({ rank: 2, login: "bob", ratedMatches: 1 });
    expect(res.body[0].rating).toBeGreaterThan(res.body[1].rating);
    // Nothing internal leaks.
    expect(Object.keys(res.body[0]).sort()).toEqual(["avatarUrl", "login", "name", "rank", "ratedMatches", "rating"]);
  });

  it("returns an empty list when nobody has played a rated match", async () => {
    const { app, users } = setup();
    await makeUser(users, "carol");
    const res = await request(app).get("/api/leaderboard");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

