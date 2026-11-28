import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { ProblemRepository } from "../problems/repository.js";
import { LocalSubmissionUpdates } from "../submissions/updates.js";
import {
  ManualQueue,
  MemoryMatchRepository,
  MemorySubmissionRepository,
  MemoryUserRepository,
  noMatches,
  problems,
} from "../testing/fakes.js";
import { INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH } from "./inviteCode.js";
import { initialState } from "./state.js";

function setup(problemRepo: ProblemRepository = problems) {
  const matches = new MemoryMatchRepository();
  const app = createApp({
    problems: problemRepo,
    matches,
    matchGate: noMatches,
    submissions: new MemorySubmissionRepository(),
    queue: new ManualQueue(),
    updates: new LocalSubmissionUpdates(),
    users: new MemoryUserRepository(),
    executorName: "fake",
  });
  return { app, matches };
}

const CODE_PATTERN = new RegExp(`^[${INVITE_CODE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);

describe("matches", () => {
  it("creates a match and returns 201 with an invite code", async () => {
    const res = await request(setup().app).post("/api/matches");
    expect(res.status).toBe(201);
    expect(res.body.code).toMatch(CODE_PATTERN);
  });

  it("hides the problem while waiting", async () => {
    const { app } = setup();
    const { body } = await request(app).post("/api/matches");
    const res = await request(app).get(`/api/matches/${body.code}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ code: body.code, phase: "waiting" });
    expect(res.body).not.toHaveProperty("problem");
  });

  it("still hides the problem during the countdown", async () => {
    const { app, matches } = setup();
    const { body } = await request(app).post("/api/matches");
    const record = (await matches.getByCode(body.code))!;
    await matches.saveState(record.id, { ...initialState(), phase: "countdown", startsAt: 1_000, endsAt: 901_000 });

    const res = await request(app).get(`/api/matches/${body.code}`);
    expect(res.body).toMatchObject({ phase: "countdown", startsAt: 1_000 });
    expect(res.body).not.toHaveProperty("problem");
  });

  it("shows the problem once the match is active", async () => {
    const { app, matches } = setup();
    const { body } = await request(app).post("/api/matches");
    const record = (await matches.getByCode(body.code))!;
    await matches.saveState(record.id, { ...initialState(), phase: "active", startsAt: 1_000, endsAt: 901_000 });

    const res = await request(app).get(`/api/matches/${body.code}`);
    expect(res.body).toMatchObject({
      phase: "active",
      startsAt: 1_000,
      endsAt: 901_000,
      problem: { slug: "a-plus-b", title: "A + B", difficulty: "easy" },
    });
  });

  it("404s on an unknown code", async () => {
    const res = await request(setup().app).get("/api/matches/ZZZZZZ");
    expect(res.status).toBe(404);
  });

  it("returns 503 when there are no problems", async () => {
    const { app } = setup({ ...problems, random: async () => null });
    const res = await request(app).post("/api/matches");
    expect(res.status).toBe(503);
  });
});
