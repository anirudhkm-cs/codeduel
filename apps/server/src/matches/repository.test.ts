/**
 * create()'s retry loop, with a fake pool: a real database will practically
 * never produce an invite code collision on demand.
 */
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { type MatchRecord, PgMatchRepository } from "./repository.js";

const record: MatchRecord = {
  id: "00000000-0000-4000-8000-000000000001",
  inviteCode: "ABC234",
  problemId: 1,
  phase: "waiting",
  startsAt: null,
  endsAt: null,
  winnerId: null,
  endReason: null,
  createdAt: new Date(),
};

const collision = { code: "23505" };

function setup() {
  const query = vi.fn();
  const repo = new PgMatchRepository({ query } as unknown as pg.Pool);
  return { query, repo };
}

describe("PgMatchRepository.create", () => {
  it("retries with a new code after a collision", async () => {
    const { query, repo } = setup();
    query.mockRejectedValueOnce(collision).mockResolvedValueOnce({ rows: [record] });

    await expect(repo.create(1)).resolves.toEqual(record);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("rethrows other errors without retrying", async () => {
    const { query, repo } = setup();
    query.mockRejectedValueOnce(new Error("connection refused"));

    await expect(repo.create(1)).rejects.toThrow("connection refused");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("gives up after five collisions in a row", async () => {
    const { query, repo } = setup();
    query.mockRejectedValue(collision);

    await expect(repo.create(1)).rejects.toThrow("Could not generate a unique invite code");
    expect(query).toHaveBeenCalledTimes(5);
  });
});
