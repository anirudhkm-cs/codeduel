import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import { authRoutes, type AuthDeps } from "./auth/routes.js";
import { LANGUAGES } from "./judge/languages.js";
import { matchRoutes, type MatchDeps } from "./matches/routes.js";
import { problemRoutes } from "./problems/routes.js";
import { submissionRoutes, type SubmissionDeps } from "./submissions/routes.js";
import { leaderboardRoutes, userRoutes } from "./users/routes.js";

export interface AppDeps extends SubmissionDeps, MatchDeps, AuthDeps {
  executorName: string;
  corsOrigin?: string;
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.use(cors({ origin: deps.corsOrigin ?? true }));
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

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
  app.use("/api/matches", matchRoutes(deps));
  app.use("/api/users", userRoutes(deps));
  app.use("/api/leaderboard", leaderboardRoutes(deps));
  app.use("/api", authRoutes(deps)); // /api/auth/* and /api/me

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
