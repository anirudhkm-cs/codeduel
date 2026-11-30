import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachApp } from "./attachApp.js";

// Same order as index.ts: Socket.IO first, then the app.
describe("attachApp", () => {
  const app = vi.fn((_req, res) => res.end("app"));
  let server: HttpServer;
  let io: Server;
  let url: string;

  beforeEach(async () => {
    app.mockClear();
    server = createServer();
    io = new Server(server, { allowRequest: (req, cb) => cb(null, req.headers.origin !== "https://evil.example") });
    attachApp(server, app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    url = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await io.close();
  });

  const handshake = (headers: Record<string, string> = {}) =>
    fetch(`${url}/socket.io/?EIO=4&transport=polling`, { headers });

  it("leaves Socket.IO's requests to Socket.IO, accepted or refused", async () => {
    expect((await handshake()).status).toBe(200);
    expect((await handshake({ Origin: "https://evil.example" })).status).toBe(403);
    expect(app).not.toHaveBeenCalled();
  });

  it("serves everything else with the app", async () => {
    for (const path of ["/", "/api/health", "/socket.io-notes"]) {
      expect(await (await fetch(url + path)).text()).toBe("app");
    }
    expect(app).toHaveBeenCalledTimes(3);
  });
});
