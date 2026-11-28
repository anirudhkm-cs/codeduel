import { describe, expect, it } from "vitest";
import { playerIdFor } from "../matches/identity.js";
import { MemoryUserRepository } from "../testing/fakes.js";
import { resolveIdentity, sha256, userPlayerId } from "./identity.js";

const GUEST = "g".repeat(32);

async function signedIn() {
  const users = new MemoryUserRepository();
  const user = await users.upsertFromGithub({ githubId: 1, login: "octocat", name: null, avatarUrl: null });
  await users.createSession(user.id, sha256("sess"), new Date(Date.now() + 60_000));
  return { users, user };
}

describe("resolveIdentity", () => {
  it("is the guest when there's no session", async () => {
    const users = new MemoryUserRepository();
    expect(await resolveIdentity(users, { guestToken: GUEST })).toEqual({
      playerId: playerIdFor(GUEST),
      playerIds: [playerIdFor(GUEST)],
      user: null,
    });
  });

  it("is nobody without a session or a valid guest token", async () => {
    const users = new MemoryUserRepository();
    expect(await resolveIdentity(users, {})).toBeNull();
    expect(await resolveIdentity(users, { guestToken: "short" })).toBeNull();
    expect(await resolveIdentity(users, { sessionToken: "unknown", guestToken: "short" })).toBeNull();
  });

  it("is the user when signed in, and can still play as this browser's guest", async () => {
    const { users, user } = await signedIn();
    const identity = await resolveIdentity(users, { sessionToken: "sess", guestToken: GUEST });
    expect(identity).toMatchObject({ playerId: userPlayerId(user.id), playerIds: [userPlayerId(user.id), playerIdFor(GUEST)] });
    expect(identity?.user?.id).toBe(user.id);
  });

  it("never writes: linking happens at sign-in and in /api/me/link-guest", async () => {
    const { users } = await signedIn();
    const linksBefore = new Map(users.links); // just the user's own u_ seat
    await resolveIdentity(users, { sessionToken: "sess", guestToken: GUEST });
    expect(users.links).toEqual(linksBefore);
  });
});
