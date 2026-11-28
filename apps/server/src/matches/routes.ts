import { Router } from "express";
import { wrap } from "../http/wrap.js";
import type { Difficulty, Problem, ProblemRepository } from "../problems/repository.js";
import type { MatchRecord, MatchRepository } from "./repository.js";
import type { MatchPhase, MatchState } from "./state.js";

export interface MatchDeps {
  problems: ProblemRepository;
  matches: MatchRepository;
}

export interface MatchView {
  code: string;
  phase: MatchPhase;
  startsAt: number | null;
  endsAt: number | null;
  winnerId: string | null;
  endReason: MatchState["endReason"];
  problem?: { slug: string; title: string; difficulty: Difficulty };
}

const PROBLEM_VISIBLE: ReadonlySet<MatchPhase> = new Set(["active", "finished"]);

function toMatchView(record: MatchRecord, problem: Problem | null): MatchView {
  return {
    code: record.inviteCode,
    phase: record.phase,
    startsAt: record.startsAt?.getTime() ?? null,
    endsAt: record.endsAt?.getTime() ?? null,
    winnerId: record.winnerId,
    endReason: record.endReason,
    ...(problem && {
      problem: { slug: problem.slug, title: problem.title, difficulty: problem.difficulty },
    }),
  };
}

export function matchRoutes(deps: MatchDeps): Router {
  const router = Router();

  router.post(
    "/",
    wrap(async (_req, res) => {
      const problem = await deps.problems.random();
      if (!problem) {
        res.status(503).json({ error: "No problems available" });
        return;
      }
      const record = await deps.matches.create(problem.id);
      res.status(201).json({ code: record.inviteCode });
    }),
  );

  router.get(
    "/:code",
    wrap(async (req, res) => {
      const record = await deps.matches.getByCode(req.params.code!);
      if (!record) {
        res.status(404).json({ error: "Match not found" });
        return;
      }
      const problem = PROBLEM_VISIBLE.has(record.phase)
        ? await deps.problems.getById(record.problemId)
        : null;
      res.json(toMatchView(record, problem));
    }),
  );

  return router;
}