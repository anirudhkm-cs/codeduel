import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import {
  ManualQueue,
  MemoryMatchRepository,
  MemorySubmissionRepository,
  MemoryUserRepository,
  noMatches,
  problems,
} from "../testing/fakes.js";
import { LocalSubmissionUpdates } from "../submissions/updates.js";
import type { GithubProfile } from "../users/repository.js";
import type { GithubOAuth } from "./github.js";
import { sha256, userPlayerId } from "./identity.js";
import { playerIdFor } from "../matches/identity.js";

const OCTOCAT: GithubProfile = { githubId: 583231, login: "octocat", name: "The Octocat", avatarUrl: null };

const fakeGithub: GithubOAuth = {
  authorizeUrl: (state) => `https://github.example/authorize?state=${state}`,
  profileFor: async (code) => {
    if (code !== "good") throw new Error("bad_verification_code");
    return OCTOCAT;
  },
};

function setup(github: GithubOAuth | null = fakeGithub, onSignedOut?: (sessionHash: string) => void) {
  const users = new MemoryUserRepository();
  const app = createApp({
    problems,
    matches: new MemoryMatchRepository(),
    matchGate: noMatches,
    submissions: new MemorySubmissionRepository(),
    queue: new ManualQueue(),
    updates: new LocalSubmissionUpdates(),
    users,
    github: github ?? undefined,
    executorName: "fake",
    onSignedOut,
  });
  return { app, users };
}

function cookie(res: request.Response, name: string): string | undefined {
  const all = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const line = all.find((c) => c.startsWith(`${name}=`));
  return line?.slice(name.length + 1).split(";")[0];
}

async function start(app: ReturnType<typeof setup>["app"]) {
  const agent = request.agent(app);
  const res = await agent.get("/api/auth/github");
  expect(res.status).toBe(302);
  const state = new URL(res.headers.location!).searchParams.get("state")!;
  return { agent, state };
}

describe("GitHub sign-in", () => {
  it("redirects to GitHub with a state that's also set as an httpOnly cookie", async () => {
    const { app } = setup();
    const res = await request(app).get("/api/auth/github");
    const state = new URL(res.headers.location!).searchParams.get("state");
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    expect(cookie(res, "oauth_state")).toBe(state);
    expect(String(res.headers["set-cookie"])).toMatch(/HttpOnly/);
  });

  it("signs in: creates the user, stores only the token's hash, sets the session cookie", async () => {
    const { app, users } = setup();
    const { agent, state } = await start(app);

    const res = await agent.get(`/api/auth/github/callback?code=good&state=${state}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/");
    const token = cookie(res, "session")!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(String(res.headers["set-cookie"])).toMatch(/session=.*HttpOnly.*SameSite=Lax/);

    expect([...users.sessions.keys()]).toEqual([sha256(token)]);
    const me = await agent.get("/api/me");
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ id: expect.any(String), login: "octocat", name: "The Octocat", avatarUrl: null, rating: 1200 });
    expect(users.links).toEqual(new Map([[userPlayerId(me.body.id), me.body.id]]));
  });

  it("rejects a callback whose state doesn't match this browser's", async () => {
    const { app, users } = setup();
    const { agent } = await start(app);
    const res = await agent.get("/api/auth/github/callback?code=good&state=someone-elses");
    expect(res.status).toBe(400);
    expect(users.users.size).toBe(0);
  });

  it("rejects a callback with no state cookie at all", async () => {
    const { app } = setup();
    const res = await request(app).get("/api/auth/github/callback?code=good&state=abc");
    expect(res.status).toBe(400);
  });

  it("uses each state once", async () => {
    const { app } = setup();
    const { agent, state } = await start(app);
    await agent.get(`/api/auth/github/callback?code=good&state=${state}`);
    const again = await agent.get(`/api/auth/github/callback?code=good&state=${state}`);
    expect(again.status).toBe(400);
  });

  it("returns 502 when GitHub refuses the code", async () => {
    const { app, users } = setup();
    const { agent, state } = await start(app);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await agent.get(`/api/auth/github/callback?code=bad&state=${state}`);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect(res.status).toBe(502);
    expect(users.users.size).toBe(0);
  });

  it("goes home quietly when the user cancels on GitHub", async () => {
    const { app } = setup();
    const res = await request(app).get("/api/auth/github/callback?error=access_denied&state=x");
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/");
  });

  it("is off (503) without an OAuth app configured", async () => {
    const { app } = setup(null);
    expect((await request(app).get("/api/auth/github")).status).toBe(503);
  });
});

describe("/api/me and logout", () => {
  it("401s without a session, or with an unknown one", async () => {
    const { app } = setup();
    expect((await request(app).get("/api/me")).status).toBe(401);
    expect((await request(app).get("/api/me").set("Cookie", "session=nope")).status).toBe(401);
  });

  it("logs out: deletes the session and clears the cookie", async () => {
    const { app, users } = setup();
    const { agent, state } = await start(app);
    await agent.get(`/api/auth/github/callback?code=good&state=${state}`);

    const res = await agent.post("/api/auth/logout");
    expect(res.status).toBe(204);
    expect(users.sessions.size).toBe(0);
    expect((await agent.get("/api/me")).status).toBe(401);
  });

  it("tells live sockets which session logged out", async () => {
    const signedOut: string[] = [];
    const { app, users } = setup(fakeGithub, (hash) => signedOut.push(hash));
    const { agent, state } = await start(app);
    await agent.get(`/api/auth/github/callback?code=good&state=${state}`);
    const [hash] = [...users.sessions.keys()];

    await agent.post("/api/auth/logout");
    expect(signedOut).toEqual([hash]);
  });
});

describe("POST /api/me/link-guest", () => {
  const TOKEN = "guest-token-0123456789";

  async function signedIn() {
    const { app, users } = setup();
    const { agent, state } = await start(app);
    await agent.get(`/api/auth/github/callback?code=good&state=${state}`);
    const me = (await agent.get("/api/me")).body as { id: string };
    return { agent, users, userId: me.id };
  }

  it("401s when signed out", async () => {
    const { app } = setup();
    const res = await request(app).post("/api/me/link-guest").set("X-Guest-Token", TOKEN);
    expect(res.status).toBe(401);
  });

  it("400s without a valid guest token", async () => {
    const { agent } = await signedIn();
    expect((await agent.post("/api/me/link-guest")).status).toBe(400);
    expect((await agent.post("/api/me/link-guest").set("X-Guest-Token", "short")).status).toBe(400);
  });

  it("links the guest id to the user, and linking twice is fine", async () => {
    const { agent, users, userId } = await signedIn();
    for (let i = 0; i < 2; i++) {
      expect((await agent.post("/api/me/link-guest").set("X-Guest-Token", TOKEN)).status).toBe(204);
    }
    expect(users.links.get(playerIdFor(TOKEN))).toBe(userId);
  });

  it("409s when another user already claimed that guest id", async () => {
    const { agent, users } = await signedIn();
    users.links.set(playerIdFor(TOKEN), "someone-else");
    expect((await agent.post("/api/me/link-guest").set("X-Guest-Token", TOKEN)).status).toBe(409);
  });
});

