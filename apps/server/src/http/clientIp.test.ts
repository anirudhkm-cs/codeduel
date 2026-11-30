import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { clientIp } from "./clientIp.js";

describe("clientIp", () => {
  it("returns the remote address when no proxies are trusted", () => {
    expect(clientIp("10.0.0.1", "1.1.1.1", 0)).toBe("10.0.0.1");
  });

  it("takes the entry the trusted proxy appended, ignoring spoofed ones to its left", () => {
    expect(clientIp("10.0.0.1", "6.6.6.6, 1.1.1.1", 1)).toBe("1.1.1.1");
  });

  it("walks further left for more hops", () => {
    expect(clientIp("10.0.0.1", "1.1.1.1, 2.2.2.2", 2)).toBe("1.1.1.1");
  });

  it("falls back to the leftmost address when hops exceed the chain", () => {
    expect(clientIp("10.0.0.1", "1.1.1.1", 5)).toBe("1.1.1.1");
    expect(clientIp("10.0.0.1", undefined, 1)).toBe("10.0.0.1");
  });

  it("handles a repeated header (string[]) and stray whitespace/empties", () => {
    expect(clientIp("10.0.0.1", ["6.6.6.6", " 1.1.1.1 ,"], 1)).toBe("1.1.1.1");
  });

  it("matches Express req.ip for the same headers and trust setting", async () => {
    const cases: Array<[string | undefined, number]> = [
      [undefined, 0],
      [undefined, 1],
      ["1.1.1.1", 0],
      ["1.1.1.1", 1],
      ["6.6.6.6, 1.1.1.1", 1],
      ["6.6.6.6, 1.1.1.1", 2],
      ["1.1.1.1", 3],
    ];

    for (const [xff, hops] of cases) {
      const app = express();
      app.set("trust proxy", hops);
      app.get("/", (req, res) => {
        res.json({ expressIp: req.ip, remote: req.socket.remoteAddress });
      });

      const req = request(app).get("/");
      if (xff !== undefined) req.set("X-Forwarded-For", xff);
      const { body } = await req;

      expect(clientIp(body.remote, xff, hops), `xff=${xff} hops=${hops}`).toBe(body.expressIp);
    }
  });
});
