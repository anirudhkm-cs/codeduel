import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { rateLimit, RateLimiter } from "./rateLimit.js";

function setup(capacity = 3, refillPerSec = 1) {
  let t = 0;
  const limiter = new RateLimiter({ capacity, refillPerSec, now: () => t });
  return { limiter, advance: (ms: number) => { t += ms; } };
}

describe("RateLimiter", () => {
  it("allows a burst up to capacity, then refuses", () => {
    const { limiter } = setup(3);
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);
  });

  it("refills over time, but not past capacity", () => {
    const { limiter, advance } = setup(3, 1);
    for (let i = 0; i < 3; i++) limiter.take("a");
    advance(1000);
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);

    advance(60_000); // a long wait still caps at 3
    for (let i = 0; i < 3; i++) expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);
  });

  it("reports how long until the next token", () => {
    const { limiter, advance } = setup(1, 2); // one token every 500 ms
    limiter.take("a");
    expect(limiter.take("a")).toEqual({ ok: false, retryAfterMs: 500 });
    advance(200);
    expect(limiter.take("a")).toEqual({ ok: false, retryAfterMs: 300 });
    advance(300);
    expect(limiter.take("a").ok).toBe(true);
  });

  it("sweeps only buckets that would be full by now", () => {
    const { limiter, advance } = setup(2, 1);
    limiter.take("a"); // 1 of 2 left, full again after 1 s
    advance(500);
    limiter.take("b"); // 1 of 2 left at t=500, full again at t=1500
    advance(500);      // t=1000
    limiter.sweep();
    expect(limiter.size).toBe(1); // "a" is gone, "b" stays

    advance(500);      // t=1500
    limiter.sweep();
    expect(limiter.size).toBe(0);
  });

  it("keeps keys independent", () => {
    const { limiter } = setup(1);
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);
    expect(limiter.take("b").ok).toBe(true);
  });
});

describe("rateLimit middleware", () => {
  function app(trustProxy = 0) {
    const limiter = new RateLimiter({ capacity: 1, refillPerSec: 0.2, now: () => 0 }); // 1 token per 5 s
    const a = express();
    a.set("trust proxy", trustProxy);
    a.use(
      rateLimit({
        limiter,
        key: (req) => (req.path === "/health" ? null : (req.ip ?? "")),
        message: (s) => `Too many submissions. Try again in ${s}s.`,
      }),
    );
    a.get("*", (_req, res) => {
      res.json({ ok: true });
    });
    return a;
  }

  it("refuses with 429, Retry-After and a JSON error", async () => {
    const a = app();
    expect((await request(a).get("/x")).status).toBe(200);

    const res = await request(a).get("/x");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.body).toEqual({ error: "Too many submissions. Try again in 5s." });
  });

  it("skips requests whose key is null", async () => {
    const a = app();
    for (let i = 0; i < 3; i++) expect((await request(a).get("/health")).status).toBe(200);
  });

  it("gives each X-Forwarded-For client its own bucket behind one proxy", async () => {
    const a = app(1);
    const from = (ip: string) => request(a).get("/x").set("X-Forwarded-For", ip);

    expect((await from("1.1.1.1")).status).toBe(200);
    expect((await from("1.1.1.1")).status).toBe(429);
    expect((await from("2.2.2.2")).status).toBe(200);
  });
});

