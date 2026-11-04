import { Router } from "express";
import { wrap } from "../http/wrap.js";
import type { ProblemRepository } from "./repository.js";

/** Mounted at /api/problems. */
export function problemRoutes(deps: { problems: ProblemRepository }): Router {
  const router = Router();

  router.get(
    "/",
    wrap(async (_req, res) => {
      res.json(await deps.problems.list());
    }),
  );

  router.get(
    "/:slug",
    wrap(async (req, res) => {
      const problem = await deps.problems.getBySlug(req.params.slug!);
      if (!problem) {
        res.status(404).json({ error: "Problem not found" });
        return;
      }
      const samples = await deps.problems.getTests(problem.id, { samplesOnly: true });
      res.json({
        ...problem,
        samples: samples.map((s) => ({ input: s.input, output: s.expectedOutput })),
      });
    }),
  );

  return router;
}
