import type { MatchState } from "../matches/state.js";
import type { UserRepository } from "../users/repository.js";

/**
 * Updates both players' ratings after a finished match. Rules:
 * - a guest (a player id no user has claimed) makes the match unrated;
 * - so do two seats that belong to the same user (one person on two devices);
 * - a win is 1 and a loss 0, forfeits included (the reducer sets a winner);
 * - a timeout, with no winner, is a draw (0.5);
 * - a no-show or a match aborted by a restart is unrated: nobody finished it.
 * Returns whether ratings changed: false when unrated or already rated.
 */
export async function rateMatch(
  users: Pick<UserRepository, "usersForPlayers" | "applyRatings">,
  matchId: string,
  match: Pick<MatchState, "players" | "winnerId" | "endReason">,
): Promise<boolean> {
  if (match.endReason === "no_show" || match.endReason === "aborted") return false; // nobody finished it, so it isn't a draw
  const [a, b] = match.players;
  if (!a || !b) return false; // ended before an opponent joined

  const owners = await users.usersForPlayers([a.id, b.id]);
  const userA = owners.get(a.id);
  const userB = owners.get(b.id);
  if (!userA || !userB) return false; // a guest is unrated
  if (userA === userB) return false; // the same person on two devices

  const scoreA = match.winnerId === a.id ? 1 : match.winnerId === b.id ? 0 : 0.5;
  return users.applyRatings({
    matchId,
    a: { playerId: a.id, userId: userA },
    b: { playerId: b.id, userId: userB },
    scoreA,
  });
}
