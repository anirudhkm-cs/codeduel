import { describe, expect, it } from "vitest";
import type { PlayerState } from "../matches/state.js";
import { MemoryUserRepository } from "../testing/fakes.js";
import { rateMatch } from "./rateMatch.js";

const seat = (id: string): PlayerState => ({
  id,
  name: id,
  ready: true,
  connected: true,
  forfeitsAt: null,
  passed: 0,
  total: 0,
});

/** Two users who own the seats "pa" and "pb"; "guest" belongs to nobody. */
async function setup() {
  const users = new MemoryUserRepository();
  const alice = await users.upsertFromGithub({ githubId: 1, login: "alice", name: null, avatarUrl: null });
  const bob = await users.upsertFromGithub({ githubId: 2, login: "bob", name: null, avatarUrl: null });
  await users.linkPlayer("pa", alice.id);
  await users.linkPlayer("pb", bob.id);
  const rating = async (id: string) => (await users.getById(id))!.rating;
  return { users, alice, bob, rating };
}

describe("rateMatch", () => {
  it("rates a win 1 / 0 and records before and after", async () => {
    const { users, alice, bob, rating } = await setup();
    expect(await rateMatch(users, "m1", { players: [seat("pa"), seat("pb")], winnerId: "pa", endReason: "solved" as const })).toBe(true);
    expect([await rating(alice.id), await rating(bob.id)]).toEqual([1216, 1184]);
    expect(users.ratedSeats.get("m1:pa")).toEqual({ before: 1200, after: 1216 });
  });

  it("rates the other seat's win from A's side as 0", async () => {
    const { users, alice, bob, rating } = await setup();
    await rateMatch(users, "m1", { players: [seat("pa"), seat("pb")], winnerId: "pb", endReason: "solved" as const });
    expect([await rating(alice.id), await rating(bob.id)]).toEqual([1184, 1216]);
  });

  it("rates a timeout (no winner) as a draw", async () => {
    const { users, alice, rating } = await setup();
    users.users.get(alice.id)!.rating = 1400; // a 200-point favourite
    await rateMatch(users, "m1", { players: [seat("pa"), seat("pb")], winnerId: null, endReason: "timeout" as const });
    expect(await rating(alice.id)).toBe(1392); // the favourite loses a little on a draw
  });

  it("leaves a match with a guest unrated", async () => {
    const { users, alice, rating } = await setup();
    expect(await rateMatch(users, "m1", { players: [seat("pa"), seat("guest")], winnerId: "pa", endReason: "solved" as const })).toBe(false);
    expect(await rating(alice.id)).toBe(1200);
  });

  it("leaves one user on two devices unrated", async () => {
    const { users, alice, rating } = await setup();
    await users.linkPlayer("pa-phone", alice.id);
    expect(await rateMatch(users, "m1", { players: [seat("pa"), seat("pa-phone")], winnerId: "pa", endReason: "solved" as const })).toBe(false);
    expect(await rating(alice.id)).toBe(1200);
  });

  it("rates a match only once", async () => {
    const { users, alice, rating } = await setup();
    const match = { players: [seat("pa"), seat("pb")], winnerId: "pa", endReason: "solved" as const };
    await rateMatch(users, "m1", match);
    expect(await rateMatch(users, "m1", match)).toBe(false);
    expect(await rating(alice.id)).toBe(1216);
  });

  it("leaves a no-show unrated, though it has no winner like a draw", async () => {
    const { users, alice, rating } = await setup();
    users.users.get(alice.id)!.rating = 1400;
    const match = { players: [seat("pa"), seat("pb")], winnerId: null, endReason: "no_show" as const };
    expect(await rateMatch(users, "m1", match)).toBe(false);
    expect(await rating(alice.id)).toBe(1400);
    expect(users.ratedSeats.get("m1:pa")).toBeUndefined();
  });

  it("leaves a match aborted by a restart unrated", async () => {
    const { users, alice, rating } = await setup();
    const match = { players: [seat("pa"), seat("pb")], winnerId: null, endReason: "aborted" as const };
    expect(await rateMatch(users, "m1", match)).toBe(false);
    expect(await rating(alice.id)).toBe(1200);
  });

  it("rates users by their u_ seats without any extra link", async () => {
    const { users, alice, bob, rating } = await setup();
    const match = { players: [seat(`u_${alice.id}`), seat(`u_${bob.id}`)], winnerId: `u_${alice.id}`, endReason: "solved" as const };
    expect(await rateMatch(users, "m1", match)).toBe(true);
    expect(await rating(alice.id)).toBe(1216);
  });

  it("does nothing for a match without an opponent", async () => {
    const { users } = await setup();
    expect(await rateMatch(users, "m1", { players: [seat("pa")], winnerId: null, endReason: "timeout" as const })).toBe(false);
  });
});
