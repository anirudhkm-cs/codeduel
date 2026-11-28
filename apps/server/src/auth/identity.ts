import { createHash } from "node:crypto";
import { guestTokenSchema, playerIdFor } from "../matches/identity.js";
import type { UserRecord, UserRepository } from "../users/repository.js";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface Identity {
  playerId: string;
  playerIds: string[];
  user: UserRecord | null;
}

export const userPlayerId = (userId: string) => `u_${userId}`;

export async function resolveIdentity(
  users: UserRepository,
  creds: { sessionToken?: string; guestToken?: unknown },
): Promise<Identity | null> {
  const user = creds.sessionToken ? await users.getBySession(sha256(creds.sessionToken)) : null;
  const guest = guestTokenSchema.safeParse(creds.guestToken);
  const guestPlayerId = guest.success ? playerIdFor(guest.data) : null;

  if (user) {
    const playerId = userPlayerId(user.id);
    return { playerId, playerIds: guestPlayerId ? [playerId, guestPlayerId] : [playerId], user };
  }
  return guestPlayerId ? { playerId: guestPlayerId, playerIds: [guestPlayerId], user: null } : null;
}
