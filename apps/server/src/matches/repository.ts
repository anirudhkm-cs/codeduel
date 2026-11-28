import type pg from "pg";
import { generateInviteCode } from "./inviteCode.js";
import type { MatchPhase, MatchState } from "./state.js";

const MAX_CODE_ATTEMPTS = 5;
const UNIQUE_VIOLATION = "23505";

const COLUMNS = `id, invite_code AS "inviteCode", problem_id AS "problemId", phase,
  starts_at AS "startsAt", ends_at AS "endsAt", winner_id AS "winnerId",
  end_reason AS "endReason", created_at AS "createdAt"`;

export interface MatchRecord {
  id: string;
  inviteCode: string;
  problemId: number;
  phase: MatchPhase;
  startsAt: Date | null;
  endsAt: Date | null;
  winnerId: string | null;
  endReason: MatchState["endReason"];
  createdAt: Date;
}

export interface MatchRepository {
  /** Picks a code; retries if it collides with an existing one. */
  create(problemId: number): Promise<MatchRecord>;
  getByCode(code: string): Promise<MatchRecord | null>;
  /** Joining twice is a no-op (ON CONFLICT DO NOTHING). */
  addPlayer(matchId: string, playerId: string, name: string): Promise<void>;
  /** Saves phase, times, winner and end reason from the state machine. */
  saveState(matchId: string, state: MatchState): Promise<void>;
  
  abortUnfinished(): Promise<number>;
}

export class PgMatchRepository implements MatchRepository {
  constructor(private readonly pool: pg.Pool) {}

  async create(problemId: number): Promise<MatchRecord> {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      try {
        const { rows } = await this.pool.query(
          `INSERT INTO matches (invite_code, problem_id)
           VALUES ($1, $2)
           RETURNING ${COLUMNS}`,
          [generateInviteCode(), problemId],
        );
        return rows[0];
      } catch (err) {
        // The UNIQUE constraint on invite_code caught a collision: try another code.
        if ((err as { code?: string }).code !== UNIQUE_VIOLATION) throw err;
      }
    }
    throw new Error(`Could not generate a unique invite code after ${MAX_CODE_ATTEMPTS} attempts`);
  }

  async getByCode(code: string): Promise<MatchRecord | null> {
    const { rows } = await this.pool.query(`SELECT ${COLUMNS} FROM matches WHERE invite_code = $1`, [
      code.trim().toUpperCase(),
    ]);
    return rows[0] ?? null;
  }

  async addPlayer(matchId: string, playerId: string, name: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO match_players (match_id, player_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (match_id, player_id) DO NOTHING`,
      [matchId, playerId, name],
    );
  }

  async saveState(matchId: string, state: MatchState): Promise<void> {
    await this.pool.query(
      `UPDATE matches
       SET phase = $2, starts_at = $3, ends_at = $4, winner_id = $5, end_reason = $6,
           ended_at = CASE WHEN $2 = 'finished' THEN COALESCE(ended_at, now()) ELSE ended_at END
       WHERE id = $1`,
      [matchId, state.phase, toDate(state.startsAt), toDate(state.endsAt), state.winnerId, state.endReason],
    );
  }

  async abortUnfinished(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `UPDATE matches
          SET phase = 'finished', end_reason = 'aborted', winner_id = NULL, ended_at = now()
        WHERE phase <> 'finished'`,
    );
    return rowCount ?? 0;
  }
}

function toDate(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}
