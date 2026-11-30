import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { createApp } from "./app.js";
import { HttpGithubOAuth } from "./auth/github.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { attachApp } from "./http/attachApp.js";
import { createHttpLimits } from "./http/limits.js";
import { PgMatchRepository } from "./matches/repository.js";
import { listenForMatchResults } from "./matches/results.js";
import { createMatchSockets } from "./matches/socket.js";
import { createMatchmaking } from "./matchmaking/socket.js";
import { PgProblemRepository } from "./problems/repository.js";
import { rateMatch } from "./ratings/rateMatch.js";
import { BullSubmissionQueue } from "./submissions/queue.js";
import { PgSubmissionRepository } from "./submissions/repository.js";
import { RedisSubmissionUpdates } from "./submissions/updates.js";
import { PgUserRepository } from "./users/repository.js";

const config = loadConfig();
const webDist = config.WEB_DIST ? path.resolve(config.WEB_DIST) : undefined;
// Fail now, not with a 500 on every page: the build is missing or WEB_DIST is wrong.
if (webDist && !existsSync(path.join(webDist, "index.html"))) {
  console.error(`WEB_DIST=${config.WEB_DIST}: no index.html in ${webDist}. Run npm run build first.`);
  process.exit(1);
}
const pool = createPool(config.DATABASE_URL);
const queue = new BullSubmissionQueue(config.REDIS_URL);
const updates = new RedisSubmissionUpdates(config.REDIS_URL);
const matches = new PgMatchRepository(pool);
const submissions = new PgSubmissionRepository(pool);
const users = new PgUserRepository(pool);
const problems = new PgProblemRepository(pool);
const aborted = await matches.abortUnfinished();
if (aborted > 0) console.log(`Aborted ${aborted} unfinished match(es) left over from before the restart`);
const github =
  config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET
    ? new HttpGithubOAuth({
        clientId: config.GITHUB_CLIENT_ID,
        clientSecret: config.GITHUB_CLIENT_SECRET,
        callbackUrl: config.GITHUB_CALLBACK_URL,
      })
    : undefined;

const server = createServer();
const { io, manager, limits: socketLimits } = createMatchSockets(server, {
  matches,
  users,
  corsOrigin: config.CORS_ORIGIN,
  trustProxy: config.TRUST_PROXY,
  onFinished: async (record, state) => {
    await rateMatch(users, record.id, state);
  },
});

const matchmaking = createMatchmaking(io, { problems, matches, users, manager, limits: socketLimits });
matchmaking.start();
const httpLimits = createHttpLimits();
// Drop idle buckets, or every IP and socket id ever seen stays in memory.
const sweepTimer = setInterval(() => {
  httpLimits.sweep();
  socketLimits.sweep();
}, 60_000);

const app = createApp({
  corsOrigin: config.CORS_ORIGIN,
  trustProxy: config.TRUST_PROXY,
  webDist,
  problems,
  submissions,
  matches,
  matchGate: manager,
  users,
  github,
  secureCookies: config.NODE_ENV === "production",
  queue,
  updates,
  executorName: config.EXECUTOR,
  onSignedOut: (hash) => matchmaking.signedOut(hash),
  limits: httpLimits,
});

listenForMatchResults({ updates, submissions, manager });

attachApp(server, app);
server.listen(config.PORT, () => {
  console.log(`CodeDuel API listening on http://localhost:${config.PORT} (executor: ${config.EXECUTOR})`);
});

function shutdown() {
  clearInterval(sweepTimer);
  matchmaking.stop();
  server.closeAllConnections();
  io.close(() => Promise.all([queue.close(), updates.close(), pool.end()]).then(() => process.exit(0)));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
