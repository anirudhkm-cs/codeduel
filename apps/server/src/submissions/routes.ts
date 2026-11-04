import { Router } from "express";
import { z } from "zod";
import { wrap } from "../http/wrap.js";
import type { JudgeMode, JudgeResult } from "../judge/judge.js";
import { LANGUAGE_IDS } from "../judge/languages.js";
import type { LanguageId } from "../judge/types.js";
import type { ProblemRepository } from "../problems/repository.js";
import type { SubmissionQueue } from "./queue.js";
import type { Submission, SubmissionRepository, SubmissionStatus } from "./repository.js";
import type { SubmissionUpdates } from "./updates.js";

export interface SubmissionDeps {
  problems: ProblemRepository;
  submissions: SubmissionRepository;
  queue: SubmissionQueue;
  updates: SubmissionUpdates;
}

/** What clients see of a submission. Never includes the source or internal errors. */
export interface SubmissionView {
  id: string;
  mode: JudgeMode;
  status: SubmissionStatus;
  result?: JudgeResult;
  error?: string;
}

export function toView(s: Submission): SubmissionView {
  return {
    id: s.id,
    mode: s.mode,
    status: s.status,
    ...(s.result ? { result: s.result } : {}),
    ...(s.status === "failed" ? { error: "The judge failed to run this submission. Please try again." } : {}),
  };
}

const isFinished = (status: SubmissionStatus) => status === "done" || status === "failed";

const MAX_SOURCE_BYTES = 64 * 1024;

const submissionSchema = z.object({
  problemSlug: z.string().min(1),
  language: z.enum(LANGUAGE_IDS as [LanguageId, ...LanguageId[]]),
  source: z
    .string()
    .min(1, "Source code is empty")
    .refine((s) => Buffer.byteLength(s) <= MAX_SOURCE_BYTES, "Source code is larger than 64 KB"),
  mode: z.enum(["run", "submit"]),
});

/** Mounted at /api/submissions. */
export function submissionRoutes(deps: SubmissionDeps): Router {
  const router = Router();

  /**
   * Queue a submission for judging. Returns 202 with its id right away;
   * follow progress via GET /:id or its /:id/events stream.
   *   mode=run    -> sample tests only, full input/output shown
   *   mode=submit -> all tests, hidden test data never returned
   */
  router.post(
    "/",
    wrap(async (req, res) => {
      const parsed = submissionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
        return;
      }
      const { problemSlug, language, source, mode } = parsed.data;

      const problem = await deps.problems.getBySlug(problemSlug);
      if (!problem) {
        res.status(404).json({ error: "Problem not found" });
        return;
      }

      const saved = await deps.submissions.create({ problemId: problem.id, language, source, mode });
      try {
        await deps.queue.enqueue(saved.id);
      } catch (err) {
        console.error(`Could not enqueue submission ${saved.id}`, err);
        await deps.submissions.fail(saved.id, `enqueue failed: ${(err as Error).message}`);
        res.status(503).json({ error: "The judge is busy or offline. Please try again." });
        return;
      }

      res.status(202).json({ id: saved.id, mode, status: "queued" } satisfies SubmissionView);
    }),
  );

  router.get(
    "/:id",
    wrap(async (req, res) => {
      const submission = await deps.submissions.get(req.params.id!);
      if (!submission) {
        res.status(404).json({ error: "Submission not found" });
        return;
      }
      res.json(toView(submission));
    }),
  );

  /**
   * Server-Sent Events: sends the submission's current state, then a new
   * snapshot whenever it changes, and closes once it is done or failed.
   */
  router.get(
    "/:id/events",
    wrap(async (req, res) => {
      const id = req.params.id!;
      let closed = false;
      let lastSent = "";

      const send = async () => {
        const submission = await deps.submissions.get(id);
        if (closed || !submission) return;
        const data = JSON.stringify(toView(submission));
        if (data !== lastSent) {
          res.write(`data: ${data}\n\n`);
          lastSent = data;
        }
        if (isFinished(submission.status)) finish();
      };

      // Sends run one at a time, and only after the headers are written.
      let headersWritten!: () => void;
      let chain = new Promise<void>((resolve) => (headersWritten = resolve));
      const queueSend = () => {
        chain = chain.then(send).catch((err) => {
          console.error(`Submission stream ${id} failed`, err);
          finish();
        });
      };

      // Subscribe before the first read so no update can slip in between.
      const unsubscribe = deps.updates.subscribe((updatedId) => {
        if (updatedId === id) queueSend();
      });
      const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
      const finish = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        clearInterval(heartbeat);
        res.end();
      };
      res.on("close", finish);

      let exists: boolean;
      try {
        exists = (await deps.submissions.get(id)) !== null;
      } catch (err) {
        finish();
        throw err;
      }
      if (!exists) {
        closed = true;
        unsubscribe();
        clearInterval(heartbeat);
        res.status(404).json({ error: "Submission not found" });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no", // stop nginx-style proxies from buffering the stream
      });
      queueSend();
      headersWritten();
    }),
  );

  return router;
}
