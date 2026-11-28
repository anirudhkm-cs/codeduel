import { Router } from "express";
import { z } from "zod";
import { wrap } from "../http/wrap.js";
import type { HistoryCursor, MatchHistoryPage, UserRepository } from "./repository.js";

export interface UserDeps {
  users: UserRepository;
}

export const HISTORY_PAGE_SIZE = 20;

const cursorSchema = z.object({ endedAt: z.string().datetime(), id: z.string().uuid() });

/** Opaque to clients: base64url JSON, so the URL never depends on its shape. */
export const encodeCursor = (c: HistoryCursor) => Buffer.from(JSON.stringify(c)).toString("base64url");

function decodeCursor(raw: string): HistoryCursor | null {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Mounted at /api/users. */
export function userRoutes(deps: UserDeps): Router {
  const router = Router();

  router.get(
    "/:login",
    wrap(async (req, res) => {
      const profile = await deps.users.getProfileByLogin(req.params.login!);
      if (!profile) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      // Public fields only: no internal id or GitHub id.
      res.json({
        login: profile.login,
        name: profile.name,
        avatarUrl: profile.avatarUrl,
        rating: profile.rating,
        ratedMatches: profile.ratedMatches,
      });
    }),
  );

  /**
   * Finished matches, newest first, `HISTORY_PAGE_SIZE` at a time. Guest matches the user
   * linked to their account are included (unrated): they're the user's own games.
   */
  router.get(
    "/:login/matches",
    wrap(async (req, res) => {
      let before: HistoryCursor | undefined;
      if (req.query.before !== undefined) {
        const decoded = typeof req.query.before === "string" ? decodeCursor(req.query.before) : null;
        if (!decoded) {
          res.status(400).json({ error: "Invalid cursor" });
          return;
        }
        before = decoded;
      }
      const profile = await deps.users.getProfileByLogin(req.params.login!);
      if (!profile) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      // One extra row tells us whether there's another page, without a count query.
      const rows = await deps.users.matchHistory(profile.id, { limit: HISTORY_PAGE_SIZE + 1, before });
      const matches = rows.slice(0, HISTORY_PAGE_SIZE);
      const last = matches.at(-1);
      const page: MatchHistoryPage = {
        matches,
        nextCursor: rows.length > HISTORY_PAGE_SIZE && last ? encodeCursor({ endedAt: last.endedAt, id: last.matchId }) : null,
      };
      res.json(page);
    }),
  );

  return router;
}

export const LEADERBOARD_SIZE = 50;

/** Mounted at /api/leaderboard. */
export function leaderboardRoutes(deps: UserDeps): Router {
  const router = Router();

  router.get(
    "/",
    wrap(async (_req, res) => {
      const users = await deps.users.leaderboard(LEADERBOARD_SIZE);
      // Public fields only, as in GET /api/users/:login. Rank is the position: the
      // created_at tiebreak gives a total order, so no two users share a rank.
      res.json(
        users.map((u, i) => ({
          rank: i + 1,
          login: u.login,
          name: u.name,
          avatarUrl: u.avatarUrl,
          rating: u.rating,
          ratedMatches: u.ratedMatches,
        })),
      );
    }),
  );

  return router;
}
