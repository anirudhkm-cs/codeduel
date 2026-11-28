
import { afterAll, describe, expect, it } from "vitest";
import { INVITE_CODE_ALPHABET } from "../matches/inviteCode.js";
import { PgMatchRepository } from "../matches/repository.js";
import { initialState, type MatchState } from "../matches/state.js";
import { PgProblemRepository } from "../problems/repository.js";
import { PgSubmissionRepository } from "../submissions/repository.js";
import { PgUserRepository, type HistoryCursor } from "../users/repository.js";
import { migrate } from "./migrate.js";
import { createPool } from "./pool.js";
import { seed } from "./seed.js";
import { PROBLEMS } from "./seed/problems.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("database", { timeout: 20_000 }, () => {
  const pool = createPool(url!);
  afterAll(() => pool.end());

  it("migrates, seeds, and reads problems back", async () => {
    await migrate(pool);
    await migrate(pool);
    await seed(pool);
    await seed(pool);

    const repo = new PgProblemRepository(pool);
    const list = await repo.list();
    expect(list.length).toBeGreaterThanOrEqual(PROBLEMS.length);
    expect(list.map((x) => x.id)).toContain((await repo.random())?.id);

    const p = await repo.getBySlug("a-plus-b");
    expect(p).toMatchObject({ title: "A + B", timeLimitMs: 2000 });
    const samples = await repo.getTests(p!.id, { samplesOnly: true });
    const all = await repo.getTests(p!.id, { samplesOnly: false });
    expect(samples).toHaveLength(2);
    expect(samples[0]).toEqual({ ordinal: 1, input: "1 2\n", expectedOutput: "3\n", isSample: true });
    expect(all.length).toBeGreaterThan(samples.length);

    const submissions = new PgSubmissionRepository(pool);
    const saved = await submissions.create({
      problemId: p!.id,
      language: "python",
      source: "print(3)",
      mode: "run",
    });
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await submissions.get(saved.id)).toMatchObject({
      status: "queued",
      result: null,
      problemId: p!.id,
      matchId: null,
      playerId: null,
    });

    await submissions.markRunning(saved.id);
    expect((await submissions.get(saved.id))?.status).toBe("running");

    const result = { verdict: "accepted" as const, passed: 2, total: 2, maxTimeMs: 12, tests: [] };
    await submissions.complete(saved.id, result);
    expect(await submissions.get(saved.id)).toMatchObject({ status: "done", result });

    const failed = await submissions.create({ problemId: p!.id, language: "cpp", source: "x", mode: "submit" });
    await submissions.fail(failed.id, "judge0 unreachable");
    expect(await submissions.get(failed.id)).toMatchObject({ status: "failed", error: "judge0 unreachable" });

    expect(await submissions.get("not-a-uuid")).toBeNull();
    expect(await repo.getById(p!.id)).toEqual(p);
  });

  it("creates matches, adds players and saves state", async () => {
    await migrate(pool);
    await seed(pool);
    const problem = await new PgProblemRepository(pool).getBySlug("a-plus-b");
    const matches = new PgMatchRepository(pool);

    const match = await matches.create(problem!.id);
    expect(match.inviteCode).toMatch(new RegExp(`^[${INVITE_CODE_ALPHABET}]{6}$`));
    expect(match).toMatchObject({ phase: "waiting", startsAt: null, endsAt: null, winnerId: null, endReason: null });

    const found = await matches.getByCode(`  ${match.inviteCode.toLowerCase()} `);
    expect(found).toEqual(match);

    await matches.addPlayer(match.id, "p1", "Alice");
    await matches.addPlayer(match.id, "p1", "Alice");
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM match_players WHERE match_id = $1",
      [match.id],
    );
    expect(rows[0].n).toBe(1);

    
    const submissions = new PgSubmissionRepository(pool);
    const sub = await submissions.create({
      problemId: problem!.id,
      language: "python",
      source: "print(3)",
      mode: "submit",
      matchId: match.id,
      playerId: "p1",
    });
    expect(await submissions.get(sub.id)).toMatchObject({ matchId: match.id, playerId: "p1" });

    // Someone who never joined can't submit: (match_id, player_id) must exist in match_players
    const matchSubmission = { problemId: problem!.id, language: "python", source: "print(3)", mode: "submit" } as const;
    await expect(
      submissions.create({ ...matchSubmission, matchId: match.id, playerId: "ghost" }),
    ).rejects.toMatchObject({ code: "23503" }); // foreign key violation
    // A match without a player (or the reverse) breaks the both-or-neither CHECK
    await expect(submissions.create({ ...matchSubmission, matchId: match.id })).rejects.toMatchObject({
      code: "23514",
    });

    // Finished state round-trips; ms timestamps come back as equal Dates
    const startsAt = Date.now();
    const finished: MatchState = {
      ...initialState(),
      phase: "finished",
      startsAt,
      endsAt: startsAt + 60_000,
      winnerId: "p1",
      endReason: "solved",
    };
    await matches.saveState(match.id, finished);
    const saved = await matches.getByCode(match.inviteCode);
    expect(saved).toMatchObject({ phase: "finished", winnerId: "p1", endReason: "solved" });
    expect(saved!.startsAt!.getTime()).toBe(finished.startsAt);
    expect(saved!.endsAt!.getTime()).toBe(finished.endsAt);

    // Finishing stamps ended_at once; saving the finished state again doesn't move it.
    const endedAt = async () =>
      (await pool.query(`SELECT ended_at FROM matches WHERE id = $1`, [match.id])).rows[0].ended_at as Date | null;
    const first = await endedAt();
    expect(first).toBeInstanceOf(Date);
    await matches.saveState(match.id, finished);
    expect(await endedAt()).toEqual(first);

    // Startup cleanup: unfinished matches end as aborted, finished ones are left alone.
    // (This also aborts any other unfinished match in this database, as a restart would.)
    const stuck = await matches.create(problem!.id);
    await matches.addPlayer(stuck.id, "p1", "Alice");
    expect(await matches.abortUnfinished()).toBeGreaterThanOrEqual(1);
    expect(await matches.getByCode(stuck.inviteCode)).toMatchObject({ phase: "finished", endReason: "aborted", winnerId: null });
    expect(await matches.getByCode(match.inviteCode)).toMatchObject({ endReason: "solved", winnerId: "p1" });
    expect(await endedAt()).toEqual(first);
  });

  it("upserts users, manages sessions, links players and ranks", async () => {
    await migrate(pool);
    const users = new PgUserRepository(pool);
    // Random ids so reruns against the same local DB don't collide.
    const gh = () => Math.floor(Math.random() * 1e12);
    const tag = Math.random().toString(36).slice(2, 8);
    const created: string[] = [];
    const matchIds: string[] = [];
    const upsert = async (profile: Parameters<typeof users.upsertFromGithub>[0]) => {
      const user = await users.upsertFromGithub(profile);
      created.push(user.id);
      return user;
    };

    try {
      // Upsert: same githubId → same row, updated login
      const githubId = gh();
      const first = await upsert({ githubId, login: `a-${tag}`, name: "A", avatarUrl: null });
      expect(first).toMatchObject({ githubId, rating: 1200 });
      const again = await upsert({ githubId, login: `a2-${tag}`, name: "A", avatarUrl: null });
      expect(again.id).toBe(first.id);
      expect(again.login).toBe(`a2-${tag}`);
      expect(await users.getById(first.id)).toEqual(again);
      // Every user owns their u_ seat from the start, so rating and history find it.
      expect(await users.usersForPlayers([`u_${first.id}`])).toEqual(new Map([[`u_${first.id}`, first.id]]));

      // A login freed by a rename (any case) can be taken by someone else; the old holder's is parked.
      const taker = await upsert({ githubId: gh(), login: `A2-${tag}`, name: null, avatarUrl: null });
      expect(taker.login).toBe(`A2-${tag}`);
      expect((await users.getById(first.id))!.login).toBe(`a2-${tag}~${githubId}`);
      // Their next sign-in brings their current login back.
      expect((await upsert({ githubId, login: `a3-${tag}`, name: "A", avatarUrl: null })).login).toBe(`a3-${tag}`);

      // Sessions: valid, expired, deleted
      await users.createSession(first.id, `live-${tag}`, new Date(Date.now() + 60_000));
      await users.createSession(first.id, `old-${tag}`, new Date(Date.now() - 60_000));
      expect((await users.getBySession(`live-${tag}`))?.id).toBe(first.id);
      expect(await users.getBySession(`old-${tag}`)).toBeNull();
      await users.deleteSession(`live-${tag}`);
      expect(await users.getBySession(`live-${tag}`)).toBeNull();

      // Links: first owner wins
      const second = await upsert({ githubId: gh(), login: `b-${tag}`, name: null, avatarUrl: null });
      expect(await users.linkPlayer(`p-${tag}`, first.id)).toBe(first.id);
      expect(await users.linkPlayer(`p-${tag}`, second.id)).toBe(first.id);
      const owners = await users.usersForPlayers([`p-${tag}`, `nobody-${tag}`]);
      expect(owners).toEqual(new Map([[`p-${tag}`, first.id]]));

      // Leaderboard: only users with a rated match, highest rating first. Second beats first.
      await seed(pool);
      const problem = await new PgProblemRepository(pool).getBySlug("a-plus-b");
      const match = await new PgMatchRepository(pool).create(problem!.id);
      matchIds.push(match.id);
      await pool.query(`INSERT INTO match_players (match_id, player_id, name) VALUES ($1, $2, 'A'), ($1, $3, 'B')`, [
        match.id,
        `p-${tag}`,
        `q-${tag}`,
      ]);
      await users.linkPlayer(`q-${tag}`, second.id);
      await users.applyRatings({
        matchId: match.id,
        a: { playerId: `q-${tag}`, userId: second.id },
        b: { playerId: `p-${tag}`, userId: first.id },
        scoreA: 1,
      });
      const board = await users.leaderboard(100);
      const ratings = board.map((u) => u.rating);
      expect(ratings).toEqual([...ratings].sort((a, b) => b - a));
      const mine = board.filter((u) => created.includes(u.id));
      expect(mine.map((u) => [u.id, u.ratedMatches])).toEqual([
        [second.id, 1],
        [first.id, 1],
      ]); // `taker` never played, so isn't listed
    } finally {
      await pool.query(`DELETE FROM matches WHERE id = ANY($1)`, [matchIds]);
      // Leftover users would pile up at the top of the leaderboard across reruns. Cascades remove
      // their sessions and links.
      await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [created]);
    }
  });

  it("rates a match once, recording before and after", async () => {
    await migrate(pool);
    await seed(pool);
    const users = new PgUserRepository(pool);
    const matches = new PgMatchRepository(pool);
    const tag = Math.random().toString(36).slice(2, 8);
    const gh = () => Math.floor(Math.random() * 1e12);
    const alice = await users.upsertFromGithub({ githubId: gh(), login: `ra-${tag}`, name: null, avatarUrl: null });
    const bob = await users.upsertFromGithub({ githubId: gh(), login: `rb-${tag}`, name: null, avatarUrl: null });
    const problem = await new PgProblemRepository(pool).getBySlug("a-plus-b");
    const match = await matches.create(problem!.id);

    try {
      await matches.addPlayer(match.id, `pa-${tag}`, "Alice");
      await matches.addPlayer(match.id, `pb-${tag}`, "Bob");
      const rated = {
        matchId: match.id,
        a: { playerId: `pa-${tag}`, userId: alice.id },
        b: { playerId: `pb-${tag}`, userId: bob.id },
        scoreA: 1 as const,
      };

      expect(await users.applyRatings(rated)).toBe(true);
      expect((await users.getById(alice.id))!.rating).toBe(1216);
      expect((await users.getById(bob.id))!.rating).toBe(1184);
      const seats = await pool.query(
        `SELECT player_id, rating_before, rating_after FROM match_players WHERE match_id = $1 ORDER BY name`,
        [match.id],
      );
      expect(seats.rows).toEqual([
        { player_id: `pa-${tag}`, rating_before: 1200, rating_after: 1216 },
        { player_id: `pb-${tag}`, rating_before: 1200, rating_after: 1184 },
      ]);

      // Rated once: a second call changes nothing.
      expect(await users.applyRatings(rated)).toBe(false);
      expect((await users.getById(alice.id))!.rating).toBe(1216);
    } finally {
      await pool.query(`DELETE FROM matches WHERE id = $1`, [match.id]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [[alice.id, bob.id]]);
    }
  });

  it("lists a user's finished matches with result, opponent and rating change", async () => {
    await migrate(pool);
    await seed(pool);
    const users = new PgUserRepository(pool);
    const matches = new PgMatchRepository(pool);
    const tag = Math.random().toString(36).slice(2, 8);
    const gh = () => Math.floor(Math.random() * 1e12);
    const alice = await users.upsertFromGithub({ githubId: gh(), login: `ha-${tag}`, name: null, avatarUrl: null });
    const bob = await users.upsertFromGithub({ githubId: gh(), login: `hb-${tag}`, name: null, avatarUrl: null });
    await users.linkPlayer(`a1-${tag}`, alice.id);
    await users.linkPlayer(`a2-${tag}`, alice.id); // a second guest id, same user
    await users.linkPlayer(`b-${tag}`, bob.id);
    const problem = await new PgProblemRepository(pool).getBySlug("a-plus-b");
    const ids: string[] = [];

    const play = async (me: string, opp: string, oppName: string, winner: string | null, reason: string, endedAt: string) => {
      const m = await matches.create(problem!.id);
      ids.push(m.id);
      await matches.addPlayer(m.id, me, "Alice");
      await matches.addPlayer(m.id, opp, oppName);
      await pool.query(
        `UPDATE matches SET phase = 'finished', winner_id = $2, end_reason = $3, ended_at = $4 WHERE id = $1`,
        [m.id, winner, reason, endedAt],
      );
      return m.id;
    };

    try {
      const won = await play(`a1-${tag}`, `b-${tag}`, "Bob", `a1-${tag}`, "solved", "2026-01-03T00:00:00Z");
      await users.applyRatings({
        matchId: won,
        a: { playerId: `a1-${tag}`, userId: alice.id },
        b: { playerId: `b-${tag}`, userId: bob.id },
        scoreA: 1,
      });
      // Same ended_at on purpose: the id tiebreaker has to keep paging correct.
      const lost = await play(`a2-${tag}`, `g-${tag}`, "Guest", `g-${tag}`, "forfeit", "2026-01-02T00:00:00Z");
      const draw = await play(`a1-${tag}`, `b-${tag}`, "Bob", null, "timeout", "2026-01-02T00:00:00Z");
      // Nobody played these: no result, so they're left out of history.
      await play(`a1-${tag}`, `b-${tag}`, "Bob", null, "no_show", "2026-01-04T00:00:00Z");
      await play(`a1-${tag}`, `b-${tag}`, "Bob", null, "aborted", "2026-01-04T00:00:00Z");
      const unfinished = await matches.create(problem!.id);
      ids.push(unfinished.id);
      await matches.addPlayer(unfinished.id, `a1-${tag}`, "Alice");

      const all = await users.matchHistory(alice.id, { limit: 10 });
      expect(all).toHaveLength(3); // the unfinished, no-show and aborted matches are left out
      expect(all[0]!.matchId).toBe(won); // newest first
      const byId = new Map(all.map((e) => [e.matchId, e]));
      expect(byId.get(won)).toMatchObject({
        result: "won", reason: "solved", ratingChange: 16,
        opponentName: "Bob", opponentLogin: `hb-${tag}`, problemSlug: "a-plus-b",
      });
      expect(byId.get(lost)).toMatchObject({ result: "lost", ratingChange: null, opponentName: "Guest", opponentLogin: null });
      expect(byId.get(draw)).toMatchObject({ result: "draw", reason: "timeout", ratingChange: null });

      // Paging one row at a time visits every match exactly once, in the same order.
      const seen: string[] = [];
      let before: HistoryCursor | undefined;
      for (;;) {
        const [row] = await users.matchHistory(alice.id, { limit: 1, before });
        if (!row) break;
        seen.push(row.matchId);
        before = { endedAt: row.endedAt, id: row.matchId };
      }
      expect(seen).toEqual(all.map((e) => e.matchId));
    } finally {
      await pool.query(`DELETE FROM matches WHERE id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [[alice.id, bob.id]]);
    }
  });
});
