import { afterEach, describe, expect, it, vi } from "vitest";
import type { JudgeResult } from "../judge/judge.js";
import { processSubmission } from "../submissions/process.js";
import type { NewSubmission } from "../submissions/repository.js";
import { LocalSubmissionUpdates } from "../submissions/updates.js";
import { executor, MemoryMatchRepository, MemorySubmissionRepository, problems } from "../testing/fakes.js";
import { MatchManager, type MatchView } from "./manager.js";
import { listenForMatchResults } from "./results.js";
import { COUNTDOWN_MS, MATCH_DURATION_MS } from "./state.js";

const accepted: JudgeResult = { verdict: "accepted", passed: 2, total: 2, maxTimeMs: 10, tests: [] };
const wrong: JudgeResult = { verdict: "wrong_answer", passed: 1, total: 2, maxTimeMs: 10, tests: [] };

const matchSubmit: NewSubmission = {
  problemId: 1,
  language: "python",
  source: "x",
  mode: "submit",
  matchId: "m1",
  playerId: "a",
};

function setup() {
  const updates = new LocalSubmissionUpdates();
  const submissions = new MemorySubmissionRepository();
  const recordResult = vi.fn();
  listenForMatchResults({ updates, submissions, manager: { recordResult } });
  return { updates, submissions, recordResult };
}

/** Lets in-flight handlers finish (enough for the in-memory repository). */
const settle = () => new Promise((r) => setImmediate(r));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("listenForMatchResults", () => {
  it("records an accepted match submit", async () => {
    const { updates, submissions, recordResult } = setup();
    const { id } = await submissions.create(matchSubmit);
    await submissions.markRunning(id);
    await submissions.complete(id, accepted);
    await updates.publish(id);

    await vi.waitFor(() =>
      expect(recordResult).toHaveBeenCalledWith("m1", "a", { passed: 2, total: 2, accepted: true }, id),
    );
  });

  it("records a wrong answer as not accepted", async () => {
    const { updates, submissions, recordResult } = setup();
    const { id } = await submissions.create(matchSubmit);
    await submissions.complete(id, wrong);
    await updates.publish(id);

    await vi.waitFor(() =>
      expect(recordResult).toHaveBeenCalledWith("m1", "a", { passed: 1, total: 2, accepted: false }, id),
    );
  });

  it("records a failed judgement with no result, so the match stops waiting for it", async () => {
    const { updates, submissions, recordResult } = setup();
    const { id } = await submissions.create(matchSubmit);
    await submissions.fail(id, "boom");
    await updates.publish(id);

    await vi.waitFor(() => expect(recordResult).toHaveBeenCalledWith("m1", "a", null, id));
  });

  it("ignores runs, unfinished, and non-match submissions", async () => {
    const { updates, submissions, recordResult } = setup();

    const run = await submissions.create({ ...matchSubmit, mode: "run" });
    await submissions.complete(run.id, accepted);

    const running = await submissions.create(matchSubmit);
    await submissions.markRunning(running.id);

    const solo = await submissions.create({ ...matchSubmit, matchId: undefined, playerId: undefined });
    await submissions.complete(solo.id, accepted);

    for (const { id } of [run, running, solo]) await updates.publish(id);
    await settle();

    expect(recordResult).not.toHaveBeenCalled();
  });

  it("logs a failed lookup and keeps handling later updates", async () => {
    const { updates, submissions, recordResult } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = await submissions.create(matchSubmit);
    await submissions.complete(id, accepted);

    vi.spyOn(submissions, "get").mockRejectedValueOnce(new Error("db down"));
    await updates.publish(id);
    await settle();
    expect(error).toHaveBeenCalled();
    expect(recordResult).not.toHaveBeenCalled();

    await updates.publish(id);
    await vi.waitFor(() => expect(recordResult).toHaveBeenCalledTimes(1));
  });

  it("end to end: a judged accepted submit wins the match", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const updates = new LocalSubmissionUpdates();
    const submissions = new MemorySubmissionRepository();
    const matches = new MemoryMatchRepository();
    const changes: MatchView[] = [];
    const manager = new MatchManager({ matches, onChange: (v) => changes.push(v) });
    listenForMatchResults({ updates, submissions, manager });

    const record = await matches.create(1);
    await manager.join(record.inviteCode, "a", "Alice");
    await manager.join(record.inviteCode, "b", "Bob");
    manager.ready(record.inviteCode, "a");
    manager.ready(record.inviteCode, "b");
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS);

    const { id } = await submissions.create({ ...matchSubmit, source: "ok", matchId: record.id });
    await processSubmission({ problems, submissions, executor, updates }, id, { finalAttempt: true });

    await vi.waitFor(() =>
      expect(changes.at(-1)!.state).toMatchObject({ phase: "finished", winnerId: "a", endReason: "solved" }),
    );
  });

  it("end to end: a submit made in time but judged after time-up still wins", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const updates = new LocalSubmissionUpdates();
    const submissions = new MemorySubmissionRepository();
    const matches = new MemoryMatchRepository();
    const changes: MatchView[] = [];
    const manager = new MatchManager({ matches, onChange: (v) => changes.push(v) });
    listenForMatchResults({ updates, submissions, manager });

    const record = await matches.create(1);
    await manager.join(record.inviteCode, "a", "Alice");
    await manager.join(record.inviteCode, "b", "Bob");
    manager.ready(record.inviteCode, "a");
    manager.ready(record.inviteCode, "b");
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + MATCH_DURATION_MS - 1_000); // 1s left

    const { id } = await submissions.create({ ...matchSubmit, matchId: record.id });
    manager.submissionQueued(record.id, id); // what the route does
    await vi.advanceTimersByTimeAsync(2_000); // time is up, but it's still judging
    expect(changes.at(-1)!.state.phase).toBe("active");

    await submissions.complete(id, accepted);
    await updates.publish(id);
    await vi.waitFor(() =>
      expect(changes.at(-1)!.state).toMatchObject({ phase: "finished", winnerId: "a", endReason: "solved" }),
    );
  });
});
