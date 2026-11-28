import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { sha256, userPlayerId } from "../auth/identity.js";
import { playerIdFor } from "../matches/identity.js";
import type { SubmissionTarget } from "../matches/manager.js";
import {
  ManualQueue,
  MemoryMatchRepository,
  MemorySubmissionRepository,
  MemoryUserRepository,
  problem,
  problems,
} from "../testing/fakes.js";
import type { MatchGate } from "./routes.js";
import { LocalSubmissionUpdates } from "./updates.js";

const TOKEN = "t".repeat(32);
const MATCH_ID = "00000000-0000-4000-8000-0000000000aa";

/** Records what it was asked; answers whatever the test sets. */
function fakeGate(answer: SubmissionTarget) {
  const calls: { code: string; playerId: string }[] = [];
  /** Ids already playing in the match, for playerIn. */
  const inMatch = new Set<string>();
  const queued: { matchId: string; submissionId: string }[] = [];
  const dropped: { matchId: string; submissionId: string }[] = [];
  const gate: MatchGate = {
    playerIn: (_code, ids) => ids.find((id) => inMatch.has(id)),
    submissionTarget: (code, playerId) => (calls.push({ code, playerId }), answer),
    submissionQueued: (matchId, submissionId) => void queued.push({ matchId, submissionId }),
    submissionDropped: (matchId, submissionId) => void dropped.push({ matchId, submissionId }),
  };
  return { gate, calls, queued, dropped, inMatch };
}

function setup(answer: SubmissionTarget = { matchId: MATCH_ID, problemId: problem.id }) {
  const { gate, calls, queued, dropped, inMatch } = fakeGate(answer);
  const users = new MemoryUserRepository();
  const queue = new ManualQueue();
  const submissions = new MemorySubmissionRepository();
  const app = createApp({
    problems,
    matches: new MemoryMatchRepository(),
    matchGate: gate,
    submissions,
    queue,
    updates: new LocalSubmissionUpdates(),
    users,
    executorName: "fake",
  });
  const saved = () => [...submissions.rows.values()];
  return { app, calls, queued, dropped, inMatch, queue, saved, users };
}

const body = { problemSlug: "a-plus-b", language: "python", source: "ok", mode: "submit", matchCode: "ABC123" };

describe("match submissions", () => {
  it("leaves the normal flow alone and never asks the gate", async () => {
    const { app, calls, saved } = setup();
    const { matchCode: _, ...plain } = body;
    const res = await request(app).post("/api/submissions").send(plain);
    expect(res.status).toBe(202);
    expect(calls).toEqual([]);
    expect(saved()[0]).toMatchObject({ matchId: null, playerId: null });
  });

  it("401s without a guest token or with one that's too short", async () => {
    const { app, calls } = setup();
    expect((await request(app).post("/api/submissions").send(body)).status).toBe(401);
    const short = await request(app).post("/api/submissions").set("X-Guest-Token", "short").send(body);
    expect(short.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it.each([
    { error: "You are not in this match", status: 403 },
    { error: "Match not found", status: 404 },
    { error: "The match is not in progress", status: 409 },
  ] as const)("passes on the gate's $status", async (answer) => {
    const { app, saved } = setup(answer);
    const res = await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send(body);
    expect(res.status).toBe(answer.status);
    expect(res.body).toEqual({ error: answer.error });
    expect(saved()).toEqual([]);
  });

  it("400s when the match is for a different problem", async () => {
    const { app, saved } = setup({ matchId: MATCH_ID, problemId: problem.id + 1 });
    const res = await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send(body);
    expect(res.status).toBe(400);
    expect(saved()).toEqual([]);
  });

  it("saves a match submission with the match and the token's player", async () => {
    const { app, calls, saved } = setup();
    const res = await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send(body);
    expect(res.status).toBe(202);
    expect(calls).toEqual([{ code: "ABC123", playerId: playerIdFor(TOKEN) }]);
    expect(saved()[0]).toMatchObject({ matchId: MATCH_ID, playerId: playerIdFor(TOKEN) });
  });

  it("ignores a playerId in the body", async () => {
    const { app, saved } = setup();
    await request(app)
      .post("/api/submissions")
      .set("X-Guest-Token", TOKEN)
      .send({ ...body, playerId: "someone-else" });
    expect(saved()[0]).toMatchObject({ playerId: playerIdFor(TOKEN) });
  });

  it("accepts run mode in a match and saves it with the matchId", async () => {
    const { app, saved } = setup();
    const res = await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send({ ...body, mode: "run" });
    expect(res.status).toBe(202);
    expect(saved()[0]).toMatchObject({ mode: "run", matchId: MATCH_ID });
  });

  it("tells the match a submit is queued, so time-up waits for it", async () => {
    const { app, queued, saved } = setup();
    await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send(body);
    expect(queued).toEqual([{ matchId: MATCH_ID, submissionId: saved()[0]!.id }]);
  });

  it("never makes the match wait for a sample run", async () => {
    const { app, queued } = setup();
    await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send({ ...body, mode: "run" });
    expect(queued).toEqual([]);
  });

  it("stops the match waiting when the enqueue fails", async () => {
    const { app, queued, dropped, queue } = setup();
    queue.failWith = new Error("redis down");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request(app).post("/api/submissions").set("X-Guest-Token", TOKEN).send(body);
    error.mockRestore();
    expect(res.status).toBe(503);
    expect(dropped).toEqual(queued);
    expect(dropped).toHaveLength(1);
  });

  it("plays a signed-in user as their user id, with no guest token needed", async () => {
    const { app, calls, users } = setup();
    const user = await users.upsertFromGithub({ githubId: 1, login: "octocat", name: null, avatarUrl: null });
    await users.createSession(user.id, sha256("sess"), new Date(Date.now() + 60_000));

    const res = await request(app).post("/api/submissions").set("Cookie", "session=sess").send(body);
    expect(res.status).toBe(202);
    expect(calls).toEqual([{ code: "ABC123", playerId: userPlayerId(user.id) }]);
  });

  it("keeps the guest id a signed-in user joined this match with", async () => {
    const { app, calls, inMatch, users } = setup();
    const user = await users.upsertFromGithub({ githubId: 1, login: "octocat", name: null, avatarUrl: null });
    await users.createSession(user.id, sha256("sess"), new Date(Date.now() + 60_000));
    inMatch.add(playerIdFor(TOKEN)); // joined as a guest, signed in since

    await request(app).post("/api/submissions").set("Cookie", "session=sess").set("X-Guest-Token", TOKEN).send(body);
    expect(calls).toEqual([{ code: "ABC123", playerId: playerIdFor(TOKEN) }]);
  });
});
