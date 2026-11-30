import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppDeps, createApp } from "./app.js";
import { createHttpLimits } from "./http/limits.js";
import { processSubmission } from "./submissions/process.js";
import { LocalSubmissionUpdates } from "./submissions/updates.js";
import {
  executor,
  ManualQueue,
  MemoryMatchRepository,
  MemorySubmissionRepository,
  MemoryUserRepository,
  noMatches,
  problems,
} from "./testing/fakes.js";

function setup(options: Partial<Pick<AppDeps, "webDist" | "corsOrigin" | "limits">> = {}) {
  const submissions = new MemorySubmissionRepository();
  const queue = new ManualQueue();
  const updates = new LocalSubmissionUpdates();
  const app = createApp({
    problems,
    matches: new MemoryMatchRepository(),
    matchGate: noMatches,
    submissions,
    queue,
    updates,
    users: new MemoryUserRepository(),
    executorName: "fake",
    ...options,
  });
  const drain = async () => {
    for (const id of queue.ids.splice(0)) {
      await processSubmission({ problems, submissions, executor, updates }, id, { finalAttempt: true });
    }
  };
  return { app, submissions, queue, drain };
}

const submit = (app: ReturnType<typeof setup>["app"], source: string, mode: "run" | "submit") =>
  request(app).post("/api/submissions").send({ problemSlug: "a-plus-b", language: "python", source, mode });

describe("API", () => {
  it("lists problems", async () => {
    const res = await request(setup().app).get("/api/problems");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([expect.objectContaining({ slug: "a-plus-b" })]);
  });

  it("returns a problem with samples only", async () => {
    const res = await request(setup().app).get("/api/problems/a-plus-b");
    expect(res.status).toBe(200);
    expect(res.body.samples).toEqual([{ input: "1 2\n", output: "3\n" }]);
  });

  it("404s on an unknown problem", async () => {
    const res = await request(setup().app).get("/api/problems/nope");
    expect(res.status).toBe(404);
  });
});

describe("submissions", () => {
  it("queues a submission and returns 202 right away", async () => {
    const { app, queue } = setup();
    const res = await submit(app, "ok", "run");
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id: expect.any(String), mode: "run", status: "queued" });
    expect(queue.ids).toEqual([res.body.id]);

    const status = await request(app).get(`/api/submissions/${res.body.id}`);
    expect(status.body).toEqual({ id: res.body.id, mode: "run", status: "queued" });
  });

  it("run mode judges samples only", async () => {
    const { app, drain } = setup();
    const { body } = await submit(app, "ok", "run");
    await drain();
    const res = await request(app).get(`/api/submissions/${body.id}`);
    expect(res.body).toMatchObject({ status: "done", result: { verdict: "accepted", passed: 1, total: 1 } });
  });

  it("submit mode judges all tests and hides hidden data", async () => {
    const { app, drain } = setup();
    const { body } = await submit(app, "wrong", "submit");
    await drain();
    const res = await request(app).get(`/api/submissions/${body.id}`);
    expect(res.body.result).toMatchObject({ verdict: "wrong_answer", passed: 0, total: 2 });
    expect(res.body.result.tests[1]).toEqual({ ordinal: 2, verdict: "wrong_answer", timeMs: 5, isSample: false });
    expect(JSON.stringify(res.body)).not.toContain("40 2");
  });

  it("never exposes source code or internal errors", async () => {
    const { app, drain } = setup();
    const { body } = await submit(app, "crash", "submit");
    await drain().catch(() => {});
    const res = await request(app).get(`/api/submissions/${body.id}`);
    expect(res.body).toMatchObject({ status: "failed", error: expect.stringContaining("try again") });
    expect(JSON.stringify(res.body)).not.toMatch(/crash|sandbox unreachable/);
  });

  it("returns 503 and marks the submission failed when the queue is down", async () => {
    const { app, queue, submissions } = setup();
    queue.failWith = new Error("redis down");
    const error = vi.spyOn(console, "error").mockImplementation(() => {}); // the route logs it on purpose
    const res = await submit(app, "ok", "submit");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect(res.status).toBe(503);
    expect([...submissions.rows.values()][0]).toMatchObject({ status: "failed" });
  });

  it("validates the request body", async () => {
    const res = await request(setup().app)
      .post("/api/submissions")
      .send({ problemSlug: "a-plus-b", language: "cobol", source: "x", mode: "submit" });
    expect(res.status).toBe(400);
  });

  it("404s on unknown submissions", async () => {
    const { app } = setup();
    expect((await request(app).get("/api/submissions/nope")).status).toBe(404);
    expect((await request(app).get("/api/submissions/nope/events")).status).toBe(404);
  });
});

describe("submission events (SSE)", () => {
  const servers: { close(): void }[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function openStream(app: ReturnType<typeof setup>["app"], id: string) {
    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://localhost:${port}/api/submissions/${id}/events`);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    /** Resolves with the next `data:` event, or null once the server closes the stream. */
    const next = async (): Promise<{ status: string; result?: { verdict: string } } | null> => {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith("data: ")) return JSON.parse(frame.slice(6));
          continue; // heartbeat comment
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buffer += value;
      }
    };
    return { res, next };
  }

  it("streams queued → running → done, then closes", async () => {
    const { app, drain } = setup();
    const { body } = await submit(app, "ok", "submit");
    const { res, next } = await openStream(app, body.id);

    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await next()).toMatchObject({ status: "queued" });
    await drain();
    expect(await next()).toMatchObject({ status: "running" });
    expect(await next()).toMatchObject({ status: "done", result: { verdict: "accepted" } });
    expect(await next()).toBeNull();
  });

  it("sends the final state and closes for an already finished submission", async () => {
    const { app, drain } = setup();
    const { body } = await submit(app, "wrong", "run");
    await drain();
    const { next } = await openStream(app, body.id);
    expect(await next()).toMatchObject({ status: "done", result: { verdict: "wrong_answer" } });
    expect(await next()).toBeNull();
  });
});

describe("serving the web app", () => {
  /** A fake web build: index.html and one hashed asset. */
  function webDist() {
    const dir = mkdtempSync(path.join(tmpdir(), "codeduel-web-"));
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>CodeDuel</title>");
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "assets", "index-abc123.js"), "console.log(1)");
    return dir;
  }

  it("serves index.html, uncached, for app routes like a deep link", async () => {
    const { app } = setup({ webDist: webDist() });
    for (const route of ["/", "/duel/ABC123", "/u/octocat"]) {
      const res = await request(app).get(route);
      expect(res.status).toBe(200);
      expect(res.text).toContain("<title>CodeDuel</title>");
      expect(res.headers["cache-control"]).toBe("no-cache");
    }
  });

  it("serves hashed assets with a long cache, and 404s a missing file instead of sending HTML", async () => {
    const { app } = setup({ webDist: webDist() });
    const asset = await request(app).get("/assets/index-abc123.js");
    expect(asset.status).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

    const missing = await request(app).get("/assets/index-old999.js");
    expect(missing.status).toBe(404);
    expect(missing.text).not.toContain("<title>CodeDuel</title>");
  });

  it("keeps unknown /api paths a JSON 404", async () => {
    const { app } = setup({ webDist: webDist() });
    const res = await request(app).get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
  });

  it("sends a Content-Security-Policy that allows Monaco and Google Fonts", async () => {
    const { app } = setup();
    const csp = (await request(app).get("/api/health")).headers["content-security-policy"] as string;
    expect(csp).toContain("script-src 'self' https://cdn.jsdelivr.net");
    expect(csp).toContain("https://fonts.googleapis.com");
    expect(csp).toContain("https://fonts.gstatic.com");
  });

  it("sends no CORS headers unless an origin is configured", async () => {
    const origin = "http://localhost:5173";
    const sameOrigin = await request(setup().app).get("/api/health").set("Origin", origin);
    expect(sameOrigin.headers["access-control-allow-origin"]).toBeUndefined();

    const cors = await request(setup({ corsOrigin: origin }).app).get("/api/health").set("Origin", origin);
    expect(cors.headers["access-control-allow-origin"]).toBe(origin);
  });
});

describe("rate limits", () => {
  it("returns 429 with Retry-After once a person's submit bucket is empty", async () => {
    const { app, queue } = setup({ limits: createHttpLimits({ submit: { capacity: 2, refillPerSec: 0.1 } }) });
    const as = (token: string) => submit(app, "ok", "run").set("X-Guest-Token", token);
    expect((await as("alice")).status).toBe(202);
    expect((await as("alice")).status).toBe(202);

    const res = await as("alice");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("10");
    expect(res.body).toEqual({ error: "Too many submissions. Try again in 10s." });
    expect(queue.ids).toHaveLength(2); // the refused one never reached the queue

    expect((await as("bob")).status).toBe(202); // someone else on the same IP isn't affected
  });

  it("still limits by IP when every request brings a new guest token", async () => {
    const { app } = setup({ limits: createHttpLimits({ submitIp: { capacity: 3, refillPerSec: 0.1 } }) });
    for (let i = 0; i < 3; i++) expect((await submit(app, "ok", "run").set("X-Guest-Token", `t${i}`)).status).toBe(202);
    expect((await submit(app, "ok", "run").set("X-Guest-Token", "t3")).status).toBe(429);
  });

  it("never limits /api/health", async () => {
    const { app } = setup({ limits: createHttpLimits({ api: { capacity: 1, refillPerSec: 0.001 } }) });
    expect((await request(app).get("/api/languages")).status).toBe(200); // takes the only token
    expect((await request(app).get("/api/languages")).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await request(app).get("/api/health")).status).toBe(200);
  });
});

