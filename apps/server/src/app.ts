import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import { LANGUAGES } from "./judge/languages.js";
import { problemRoutes } from "./problems/routes.js";
import { submissionRoutes, type SubmissionDeps } from "./submissions/routes.js";

export interface AppDeps extends SubmissionDeps {
  /** Which executor the workers use, for /api/health. */
  executorName: string;
  corsOrigin?: string;
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.use(cors({ origin: deps.corsOrigin ?? true }));
  app.use(express.json({ limit: "100kb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, executor: deps.executorName });
  });

  app.get("/api/languages", (_req, res) => {
    res.json(
      Object.values(LANGUAGES).map(({ id, label, monaco, starter }) => ({ id, label, monaco, starter })),
    );
  });

  app.use("/api/problems", problemRoutes(deps));
  app.use("/api/submissions", submissionRoutes(deps));

  // Registered last, so errors from every router end up here.
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    console.error(err);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(500).json({ error: "Something went wrong. Please try again." });
  };
  app.use(onError);

  return app;
}
