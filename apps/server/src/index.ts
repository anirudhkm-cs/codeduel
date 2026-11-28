import { createServer } from "node:http";
import { createApp } from "./app.js";
import { HttpGithubOAuth } from "./auth/github.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { rateMatch } from "./ratings/rateMatch.js";
import { PgMatchRepository } from "./matches/repository.js";
import { listenForMatchResults } from "./matches/results.js";
import { createMatchSockets } from "./matches/socket.js";
import { PgProblemRepository } from "./problems/repository.js";
import { BullSubmissionQueue } from "./submissions/queue.js";
import { PgSubmissionRepository } from "./submissions/repository.js";
import { PgUserRepository } from "./users/repository.js";
import { RedisSubmissionUpdates } from "./submissions/updates.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const queue = new BullSubmissionQueue(config.REDIS_URL);
const updates = new RedisSubmissionUpdates(config.REDIS_URL);
const matches = new PgMatchRepository(pool);
const submissions = new PgSubmissionRepository(pool);
const users = new PgUserRepository(pool);
  config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET
    ? new HttpGithubOAuth({
        clientId: config.GITHUB_CLIENT_ID,
        clientSecret: config.GITHUB_CLIENT_SECRET,
        callbackUrl: config.GITHUB_CALLBACK_URL,
      })
    : undefined;

const server = createServer();
const { io, manager } = createMatchSockets(server, {
  matches,
  users,
  corsOrigin: config.CORS_ORIGIN,
  onFinished: async (record, state) => {
    await rateMatch(users, record.id, state);
  },
});

const app = createApp({
  problems: new PgProblemRepository(pool),
  submissions,
  matches,
  matchGate: manager,
  users,
  github,
  secureCookies: config.NODE_ENV === "production",
  queue,
  updates,
  executorName: config.EXECUTOR,
  corsOrigin: config.CORS_ORIGIN,
});

listenForMatchResults({ updates, submissions, manager });

server.on("request", app);
server.listen(config.PORT, () => {
  console.log(`CodeDuel API listening on http://localhost:${config.PORT} (executor: ${config.EXECUTOR})`);
});

function shutdown() {
  server.closeAllConnections();
  io.close(() => Promise.all([queue.close(), updates.close(), pool.end()]).then(() => process.exit(0)));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
