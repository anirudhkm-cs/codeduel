import type pg from "pg";
import { userPlayerId } from "../auth/identity.js";
import { newRatings } from "../ratings/elo.js";

// github_id is BIGINT, which pg returns as a string. The cast makes it a JS number
// (GitHub ids are far below 2^53, so nothing is lost).
const COLUMNS = `u.id, u.github_id::float8 AS "githubId", u.login, u.name,
  u.avatar_url AS "avatarUrl", u.rating, u.created_at AS "createdAt"`;

const RATED_MATCHES = `(SELECT count(DISTINCT mp.match_id)::int
    FROM player_links pl
    JOIN match_players mp ON mp.player_id = pl.player_id
   WHERE pl.user_id = u.id AND mp.rating_after IS NOT NULL)`;

export interface UserRecord {
  id: string;
  githubId: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  rating: number;
  createdAt: Date;
}

/** A user plus how many rated matches they've played, for their public profile. */
export interface UserProfile extends UserRecord {
  ratedMatches: number;
}

/** Where a page of match history ends: the next page starts strictly after this. */
export interface HistoryCursor {
  /** ISO string at the database's full precision, so equal timestamps still compare exactly. */
  endedAt: string;
  id: string;
}

/** One row of GET /api/users/:login/matches, from that user's side. */
export interface MatchHistoryEntry {
  matchId: string;
  /** ISO string (microsecond precision), also used in the paging cursor. */
  endedAt: string;
  problemSlug: string;
  problemTitle: string;
  opponentName: string;
  /** Null when the opponent was a guest, so there's no profile to link to. */
  opponentLogin: string | null;
  result: "won" | "lost" | "draw";
  reason: "solved" | "timeout" | "forfeit";
  /** Null for unrated matches (guests involved, or the same user twice). */
  ratingChange: number | null;
}

export interface MatchHistoryPage {
  matches: MatchHistoryEntry[];
  /** Pass back as `before` for the next page; null when there are no more. */
  nextCursor: string | null;
}

/** What we keep from a GitHub profile at sign-in. */
export interface GithubProfile {
  githubId: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface UserRepository {
  /**
   * Creates the user, or refreshes their login, name and avatar; matched by GitHub id,
   * since logins can change. Takes the login over from anyone who held it before a rename.
   */
  upsertFromGithub(profile: GithubProfile): Promise<UserRecord>;
  getById(id: string): Promise<UserRecord | null>;
  /** `tokenHash` is sha256 of the cookie's token; the raw token is never stored. */
  createSession(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /** The session's user, or null if it doesn't exist or has expired. */
  getBySession(tokenHash: string): Promise<UserRecord | null>;
  deleteSession(tokenHash: string): Promise<void>;
  /** Claims a guest player id for a user. The first user to claim it keeps it; returns the owner. */
  linkPlayer(playerId: string, userId: string): Promise<string>;
  /** player id → user id, for those of `playerIds` that belong to a user. */
  usersForPlayers(playerIds: string[]): Promise<Map<string, string>>;
  /** Users with at least one rated match, highest rating first; ties go to whoever joined first. */
  leaderboard(limit: number): Promise<UserProfile[]>;
  /**
   * Rates one finished match, all in one transaction: reads both users' current ratings,
   * applies newRatings, and records before/after on match_players. Returns false (and
   * changes nothing) if the match was already rated.
   */
  applyRatings(rated: RatedMatch): Promise<boolean>;
  /** Case-insensitive, like GitHub logins. */
  getProfileByLogin(login: string): Promise<UserProfile | null>;
  /**
   * The user's finished matches, newest first, across all their player ids (linked guest
   * matches included, unrated). Pass the last entry back as `before` for the next page.
   */
  matchHistory(userId: string, options: { limit: number; before?: HistoryCursor }): Promise<MatchHistoryEntry[]>;
}

/** One rated match: which seats belong to which users, and the result from A's side. */
export interface RatedMatch {
  matchId: string;
  a: { playerId: string; userId: string };
  b: { playerId: string; userId: string };
  /** 1 = A won, 0 = B won, 0.5 = draw. */
  scoreA: 0 | 0.5 | 1;
}

export class PgUserRepository implements UserRepository {
  constructor(private readonly pool: pg.Pool) {}

  async upsertFromGithub(profile: GithubProfile): Promise<UserRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // A login freed by a rename can be taken by someone else on GitHub. Move it off the
      // old holder first, or this insert hits the unique index. "~" can't appear in a GitHub
      // login, so the parked name can't collide, and their next sign-in restores their real one.
      await client.query(
        `UPDATE users SET login = login || '~' || github_id
         WHERE lower(login) = lower($1) AND github_id <> $2`,
        [profile.login, profile.githubId],
      );
      const { rows } = await client.query<UserRecord>(
        `INSERT INTO users AS u (github_id, login, name, avatar_url)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (github_id) DO UPDATE
           SET login = EXCLUDED.login, name = EXCLUDED.name, avatar_url = EXCLUDED.avatar_url
         RETURNING ${COLUMNS}`,
        [profile.githubId, profile.login, profile.name, profile.avatarUrl],
      );
      // The seat id a signed-in user plays as. Linking it here, with the user, means rating
      // and history (which both go through player_links) never miss it.
      await client.query(
        `INSERT INTO player_links (player_id, user_id) VALUES ($1, $2) ON CONFLICT (player_id) DO NOTHING`,
        [userPlayerId(rows[0]!.id), rows[0]!.id],
      );
      await client.query("COMMIT");
      return rows[0]!;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getById(id: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query<UserRecord>(`SELECT ${COLUMNS} FROM users u WHERE u.id = $1`, [id]);
    return rows[0] ?? null;
  }

  async createSession(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    // Sweep expired sessions while we're here (sessions_expires_idx makes it cheap).
    await this.pool.query(`DELETE FROM sessions WHERE expires_at <= now()`);
    await this.pool.query(`INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3)`, [
      tokenHash,
      userId,
      expiresAt,
    ]);
  }

  async getBySession(tokenHash: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query<UserRecord>(
      `SELECT ${COLUMNS} FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.expires_at > now()`,
      [tokenHash],
    );
    return rows[0] ?? null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.pool.query(`DELETE FROM sessions WHERE id = $1`, [tokenHash]);
  }

  async linkPlayer(playerId: string, userId: string): Promise<string> {
    await this.pool.query(
      `INSERT INTO player_links (player_id, user_id) VALUES ($1, $2)
       ON CONFLICT (player_id) DO NOTHING`,
      [playerId, userId],
    );
    const { rows } = await this.pool.query<{ userId: string }>(
      `SELECT user_id AS "userId" FROM player_links WHERE player_id = $1`,
      [playerId],
    );
    return rows[0]!.userId;
  }

  async usersForPlayers(playerIds: string[]): Promise<Map<string, string>> {
    const { rows } = await this.pool.query<{ playerId: string; userId: string }>(
      `SELECT player_id AS "playerId", user_id AS "userId" FROM player_links WHERE player_id = ANY($1)`,
      [playerIds],
    );
    return new Map(rows.map((r) => [r.playerId, r.userId]));
  }

  async leaderboard(limit: number): Promise<UserProfile[]> {
    // Only users with a rated match. The lateral count runs per user in index order
    // (users_rating_idx), so Postgres can stop once it has `limit` qualifying users.
    const { rows } = await this.pool.query<UserProfile>(
      `SELECT ${COLUMNS}, rated.n AS "ratedMatches"
         FROM users u
         JOIN LATERAL (
           SELECT count(DISTINCT mp.match_id)::int AS n
             FROM player_links pl
             JOIN match_players mp ON mp.player_id = pl.player_id
            WHERE pl.user_id = u.id AND mp.rating_after IS NOT NULL
         ) rated ON rated.n > 0
        ORDER BY u.rating DESC, u.created_at
        LIMIT $1`,
      [limit],
    );
    return rows;
  }

  async applyRatings({ matchId, a, b, scoreA }: RatedMatch): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // FOR UPDATE locks both rows until COMMIT, so two matches finishing at once can't
      // both read the old rating. ORDER BY id locks them in a fixed order, so two
      // transactions can't each hold one row and wait on the other (deadlock).
      // newRatings runs here, after the lock, on purpose: ratings read outside it could be stale.
      const { rows } = await client.query<{ id: string; rating: number }>(
        `SELECT id, rating FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE`,
        [[a.userId, b.userId]],
      );
      const ra = rows.find((r) => r.id === a.userId)?.rating;
      const rb = rows.find((r) => r.id === b.userId)?.rating;
      if (ra === undefined || rb === undefined) {
        throw new Error(`applyRatings: user not found (${a.userId}, ${b.userId})`);
      }
      const next = newRatings(ra, rb, scoreA);

      // The rated-once guard: a seat that already has rating_after isn't updated again.
      for (const [seat, before, after] of [
        [a, ra, next.a],
        [b, rb, next.b],
      ] as const) {
        const { rowCount } = await client.query(
          `UPDATE match_players SET rating_before = $3, rating_after = $4
           WHERE match_id = $1 AND player_id = $2 AND rating_after IS NULL`,
          [matchId, seat.playerId, before, after],
        );
        if (rowCount !== 1) {
          await client.query("ROLLBACK");
          return false;
        }
      }

      await client.query(`UPDATE users SET rating = $1 WHERE id = $2`, [next.a, a.userId]);
      await client.query(`UPDATE users SET rating = $1 WHERE id = $2`, [next.b, b.userId]);
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getProfileByLogin(login: string): Promise<UserProfile | null> {
    // count() returns bigint, which pg hands back as a string, so cast it to int.
    // DISTINCT handles one user holding both seats through two linked guest ids.
    const { rows } = await this.pool.query<UserProfile>(
      `SELECT ${COLUMNS},
         (SELECT count(DISTINCT mp.match_id)::int
            FROM player_links pl
            JOIN match_players mp ON mp.player_id = pl.player_id
           WHERE pl.user_id = u.id AND mp.rating_after IS NOT NULL) AS "ratedMatches"
       FROM users u
       WHERE lower(u.login) = lower($1)`,
      [login],
    );
    return rows[0] ?? null;
  }

  async matchHistory(
    userId: string,
    { limit, before }: { limit: number; before?: HistoryCursor },
  ): Promise<MatchHistoryEntry[]> {
    // me = this user's seat (through any of their player ids); opp = the other seat, whose
    // login exists only if a user has claimed that player id. ended_at goes out as text at
    // full (microsecond) precision: a JS Date would round it to milliseconds, and the
    // cursor could then skip rows that share a millisecond.
    const { rows } = await this.pool.query<MatchHistoryEntry>(
      `SELECT m.id AS "matchId",
              to_char(m.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "endedAt",
              p.slug AS "problemSlug", p.title AS "problemTitle",
              opp.name AS "opponentName", ou.login AS "opponentLogin",
              CASE WHEN m.winner_id IS NULL THEN 'draw'
                   WHEN m.winner_id = me.player_id THEN 'won'
                   ELSE 'lost' END AS result,
              m.end_reason AS reason,
              me.rating_after - me.rating_before AS "ratingChange"
         FROM player_links pl
         JOIN match_players me ON me.player_id = pl.player_id
         JOIN matches m ON m.id = me.match_id
         JOIN problems p ON p.id = m.problem_id
         JOIN match_players opp ON opp.match_id = m.id AND opp.player_id <> me.player_id
         LEFT JOIN player_links opl ON opl.player_id = opp.player_id
         LEFT JOIN users ou ON ou.id = opl.user_id
        WHERE pl.user_id = $1
          AND m.phase = 'finished' AND m.ended_at IS NOT NULL
          -- No-shows and restart-aborted matches have no result: they aren't games played.
          AND m.end_reason NOT IN ('no_show', 'aborted')
          -- Both seats being this user (two linked guest ids) isn't a duel: leave it out.
          AND opl.user_id IS DISTINCT FROM $1
          AND ($2::timestamptz IS NULL OR (m.ended_at, m.id) < ($2::timestamptz, $3::uuid))
        ORDER BY m.ended_at DESC, m.id DESC
        LIMIT $4`,
      [userId, before?.endedAt ?? null, before?.id ?? null, limit],
    );
    return rows;
  }
}
