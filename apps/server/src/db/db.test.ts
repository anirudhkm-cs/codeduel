/**
 * Integration test against a real Postgres. Runs when DATABASE_URL is set
 * (CI provides one); skipped otherwise.
 */
import { afterAll, describe, expect, it } from "vitest";
import { INVITE_CODE_ALPHABET } from "../matches/inviteCode.js";
import { PgMatchRepository } from "../matches/repository.js";
import { initialState, type MatchState } from "../matches/state.js";
import { PgProblemRepository } from "../problems/repository.js";
import { PgSubmissionRepository } from "../submissions/repository.js";
import { migrate } from "./migrate.js";
import { createPool } from "./pool.js";
import { seed } from "./seed.js";
import { PROBLEMS } from "./seed/problems.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("database", () => {
  const pool = createPool(url!);
  afterAll(() => pool.end());

  it("migrates, seeds, and reads problems back", async () => {
    await migrate(pool);
    await migrate(pool); // idempotent
    await seed(pool);
    await seed(pool); // idempotent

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

    // Submission lifecycle: queued → running → done
    const submissions = new PgSubmissionRepository(pool);
    const saved = await submissions.create({
      problemId: p!.id,
      language: "python",
      source: "print(3)",
      mode: "run",
    });
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await submissions.get(saved.id)).toMatchObject({ status: "queued", result: null, problemId: p!.id });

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

    // Codes are found however they're typed
    const found = await matches.getByCode(`  ${match.inviteCode.toLowerCase()} `);
    expect(found).toEqual(match);
    // Outside the alphabet, so no generated code can ever match it
    expect(await matches.getByCode("000000")).toBeNull();

    // Joining twice (refresh, reconnect) keeps one row
    await matches.addPlayer(match.id, "p1", "Alice");
    await matches.addPlayer(match.id, "p1", "Alice");
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM match_players WHERE match_id = $1",
      [match.id],
    );
    expect(rows[0].n).toBe(1);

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
  });
});
