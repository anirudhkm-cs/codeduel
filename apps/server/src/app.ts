import path from "node:path";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type ErrorRequestHandler, type Request } from "express";
import helmet from "helmet";
import { sha256 } from "./auth/identity.js";
import { authRoutes, SESSION_COOKIE, type AuthDeps } from "./auth/routes.js";
import { createHttpLimits, type HttpLimits } from "./http/limits.js";
import { rateLimit, type RateLimiter } from "./http/rateLimit.js";
import { LANGUAGES } from "./judge/languages.js";
import { matchRoutes, type MatchDeps } from "./matches/routes.js";
import { problemRoutes } from "./problems/routes.js";
import { submissionRoutes, type SubmissionDeps } from "./submissions/routes.js";
import { leaderboardRoutes, userRoutes } from "./users/routes.js";

export interface AppDeps extends SubmissionDeps, MatchDeps, AuthDeps {
  executorName: string;
  /** Unset = same-origin only: no CORS middleware. */
  corsOrigin?: string;
  /** Proxy hops in front of us (1 behind Caddy), so req.ip is the visitor's address. */
  trustProxy?: number;
  /** The built web app (apps/web/dist). When set, it's served with an SPA fallback. */
  webDist?: string;
  /** Rate limiters; tests pass tight ones. */
  limits?: HttpLimits;
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  const limits = deps.limits ?? createHttpLimits();
  // trust proxy is set, so this is the visitor's IP, not Caddy's
  const byIp = (req: Request) => req.ip ?? "unknown";
  // Who is submitting, without a database lookup: the session cookie, else the guest token, else the IP.
  // Both are hashed so the limiter never holds a secret. Made-up tokens still share the per-IP bucket.
  const byPerson = (req: Request) => {
    const session: unknown = req.cookies?.[SESSION_COOKIE];
    if (typeof session === "string" && session) return `s:${sha256(session)}`;
    const guest = req.get("X-Guest-Token");
    if (guest) return `g:${sha256(guest)}`;
    return `ip:${byIp(req)}`;
  };
  const limit = (limiter: RateLimiter, what: string, key: (req: Request) => string = byIp) =>
    rateLimit({ limiter, key, message: (s) => `Too many ${what}. Try again in ${s}s.` });

  app.set("trust proxy", deps.trustProxy ?? 0);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // @monaco-editor/react loads Monaco from jsdelivr by default
          scriptSrc: ["'self'", "https://cdn.jsdelivr.net"],
          // Google Fonts: the stylesheet from googleapis, the font files from gstatic
          styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "data:", "https://cdn.jsdelivr.net", "https://fonts.gstatic.com"],
          workerSrc: ["'self'", "blob:"],
          imgSrc: ["'self'", "data:", "https://avatars.githubusercontent.com"],
          connectSrc: ["'self'"], // covers same-origin ws:// / wss:// for Socket.IO
          upgradeInsecureRequests: null, // Caddy handles HTTPS; this would break plain http://localhost
        },
      },
    }),
  );
  if (deps.corsOrigin) app.use(cors({ origin: deps.corsOrigin, credentials: true }));

  // Catch-all: before body parsing, so a flood is turned away before we read 100kb of JSON
  app.use(
    "/api",
    rateLimit({
      limiter: limits.api,
      // Mounted at /api, so req.path has the prefix removed: "/health", not "/api/health"
      key: (req) => (req.path === "/health" ? null : byIp(req)),
      message: (s) => `Too many requests. Try again in ${s}s.`,
    }),
  );
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  // Per-route limits. Each one calls next() on success, so the routers below still handle the request.
  app.post("/api/submissions", limit(limits.submitIp, "submissions"), limit(limits.submit, "submissions", byPerson));
  app.post("/api/matches", limit(limits.match, "new matches"));
  app.use("/api/auth/github", limit(limits.signIn, "sign-in attempts")); // the redirect and /callback
  app.post("/api/me/link-guest", limit(limits.linkGuest, "requests"));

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

  // Unknown /api/* → JSON 404, never index.html
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  if (deps.webDist) {
    const webDist = deps.webDist;
    const indexHtml = path.join(webDist, "index.html");

    app.use(
      express.static(webDist, {
        index: false, // the fallback below serves index.html so it gets no-cache
        setHeaders(res, filePath) {
          if (filePath.startsWith(path.join(webDist, "assets") + path.sep)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      }),
    );

    app.get("*", (req, res, next) => {
      if (
        req.path.startsWith("/api") ||
        req.path.startsWith("/socket.io") ||
        // A path with an extension is a file: a stale /assets/x.js gets a real 404, not HTML.
        // Safe because no app route has a dot (GitHub logins and problem slugs can't).
        path.extname(req.path) !== ""
      ) {
        next();
        return;
      }
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(indexHtml);
    });
  }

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
