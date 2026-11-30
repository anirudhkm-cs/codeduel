# CodeDuel ⚔️

### ▶️ [Play now at codeduel.duckdns.org](https://codeduel.duckdns.org)

Real-time competitive coding duels. Two players get the same problem, write code in the browser, and race to pass every hidden test first.

## Features

- **Practice solo.** Solve problems in Python, JavaScript, C++ or Java in a VS Code–style editor. Run the sample tests, then submit against the hidden tests.
- **Duel a friend.** Share an invite link, ready up, and race. A countdown synced to the server starts both players at once, you can watch your opponent's progress live, and the first to pass every test wins.
- **Ranked matchmaking.** Join a queue that pairs you with a player near your rating. The search widens the longer you wait.
- **Ratings and profiles.** Rated matches update your Elo. Profiles show your match history, and a leaderboard ranks the top players.
- **Guest or GitHub sign-in.** Play right away as a guest, or sign in with GitHub for ratings and matchmaking.

## Tech stack

| Layer | Tech | How it's used |
|---|---|---|
| Frontend | React, TypeScript, Vite, Monaco | Single-page app with the in-browser code editor |
| Backend | Node, Express, TypeScript, Zod | REST API, request validation, and the server-side referee for every match |
| Real-time | Socket.IO, Server-Sent Events | Socket.IO runs duels and matchmaking. SSE streams each submission's judging status. |
| Queue | BullMQ on Redis | Submissions go on a job queue that separate judge workers process. Redis pub/sub sends status updates back. |
| Database | PostgreSQL | Problems, tests, submissions, matches, users and ratings |
| Sandbox | Judge0 (self-hosted) | Runs untrusted code in isolation with CPU, memory and network limits |
| Auth | GitHub OAuth | Sign-in, with sessions in httpOnly cookies |
| Deploy | Docker Compose, Caddy | One-VPS stack with automatic HTTPS |
| Testing | Vitest, Supertest, GitHub Actions | Unit and integration tests run in CI on every push |

The API never runs user code. Judge workers send it to the Judge0 sandbox, and the server compares the output itself.

## Run locally

Requires Node 22+ and Docker.

```bash
npm install
npm run infra:up                              # Postgres + Redis
cp apps/server/.env.example apps/server/.env
npm run db:migrate && npm run db:seed
npm run dev                                   # web on :5173, API on :4000
```
