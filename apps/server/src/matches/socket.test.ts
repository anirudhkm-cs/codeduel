import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256, userPlayerId } from "../auth/identity.js";
import { MemoryMatchRepository, MemoryUserRepository } from "../testing/fakes.js";
import type { MatchView } from "./manager.js";
import { createMatchSockets, type JoinResult } from "./socket.js";
import { createSocketLimits } from "./socketLimits.js";

let httpServer: HttpServer;
let url: string;
let matches: MemoryMatchRepository;
let users: MemoryUserRepository;
let close: () => Promise<void>;
const clients: ClientSocket[] = [];

beforeEach(async () => {
  matches = new MemoryMatchRepository();
  users = new MemoryUserRepository();
  httpServer = createServer();
  const { io } = createMatchSockets(httpServer, { matches, users });
  // listen on port 0 (the OS picks a free port), then read it from httpServer.address()
  // set url = `http://localhost:${port}`
  // close = () => new Promise((resolve) => io.close(() => resolve()))
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address() as AddressInfo;
  url = `http://localhost:${port}`;
  close = () => new Promise((resolve) => io.close(() => resolve()));
});

afterEach(async () => {
  // disconnect every client in `clients`, empty the array, then await close()
  for (const socket of clients) socket.disconnect();
  clients.length = 0;
  await close(); // io.close() also closes httpServer
});

/** A client with its own guest token (and a session cookie, if signed in). Returns once connected. */
async function connect(token: string, name: string, cookie?: string, at = url): Promise<ClientSocket> {
  const socket = connectClient(at, {
    auth: { token, name },
    extraHeaders: cookie ? { cookie } : {},
    transports: ["websocket"],
    forceNew: true,      // every call gets its own connection, even with the same token (two tabs)
    reconnection: false, // a test should fail fast, not retry
  });
  clients.push(socket);
  // resolve on "connect", reject on "connect_error"
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject); // the Error carries the server's message
  });
}

async function serverWith(overrides: Parameters<typeof createSocketLimits>[0]) {
  const http = createServer();
  const { io } = createMatchSockets(http, { matches, users, limits: createSocketLimits(overrides) });
  await new Promise<void>((resolve) => http.listen(0, resolve));
  const { port } = http.address() as AddressInfo;
  return { url: `http://localhost:${port}`, close: () => new Promise<void>((r) => io.close(() => r())) };
}

/** Sends match:join and resolves with the ack. */
function join(socket: ClientSocket, code: string): Promise<JoinResult> {
  return socket.emitWithAck("match:join", code);
}

/** Resolves with the next match:state broadcast that matches `test`. */
function nextState(socket: ClientSocket, test: (v: MatchView) => boolean): Promise<MatchView> {
  return new Promise((resolve) => {
    const onState = (view: MatchView) => {
      if (!test(view)) return;
      socket.off("match:state", onState);
      resolve(view);
    };
    socket.on("match:state", onState);
  });
}

/** Signs a GitHub user in (in the fake repository) and returns their id and session cookie. */
async function signIn(login: string) {
  const user = await users.upsertFromGithub({ githubId: login.length, login, name: null, avatarUrl: null });
  const token = `session-${login}`;
  await users.createSession(user.id, sha256(token), new Date(Date.now() + 60_000));
  return { userId: user.id, cookie: `session=${token}` };
}

const ALICE = "alice-token-0123456789";
const BOB = "bob-token-0123456789ab";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function newMatch(): Promise<string> {
  return (await matches.create(1)).inviteCode;
}

/** Narrows a JoinResult to the success case, failing the test otherwise. */
function joined(result: JoinResult) {
  if ("error" in result) throw new Error(result.error);
  return result;
}

/** Collects every match:state the socket receives, for "nothing happened" checks. */
function record(socket: ClientSocket): MatchView[] {
  const seen: MatchView[] = [];
  socket.on("match:state", (view: MatchView) => seen.push(view));
  return seen;
}

const player = (view: MatchView | undefined, id: string) =>
  view?.state.players.find((p) => p.id === id);

describe("match sockets", () => {
  it("rejects a bad handshake", async () => {
    await expect(connect("short", "Alice")).rejects.toThrow("Invalid guest token or name");
  });

  it("accepts a browser on this server's own origin and refuses any other", async () => {
    const withOrigin = (origin: string) => {
      const socket = connectClient(url, {
        auth: { token: "guest-token-0123456789", name: "Alice" },
        extraHeaders: { origin },
        transports: ["websocket"],
        forceNew: true,
        reconnection: false,
      });
      clients.push(socket);
      return new Promise<boolean>((resolve) => {
        socket.once("connect", () => resolve(true));
        socket.once("connect_error", () => resolve(false));
      });
    };
    expect(await withOrigin(url)).toBe(true);
    expect(await withOrigin("https://evil.example")).toBe(false);
  });

  it("returns your public id and the view, never the token", async () => {
    const code = await newMatch();
    const result = joined(await join(await connect(ALICE, "Alice"), code));

    expect(result.you).toMatch(/^[0-9a-f]{16}$/);
    expect(result.view.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain(ALICE);
  });

  it("shows both players and starts the countdown when both are ready", async () => {
    const code = await newMatch();
    const alice = await connect(ALICE, "Alice");
    const bob = await connect(BOB, "Bob");
    const a = joined(await join(alice, code));
    const b = joined(await join(bob, code));
    expect(b.view.state.players.map((p) => p.id)).toEqual([a.you, b.you]);

    const aliceSees = nextState(alice, (v) => v.state.phase === "countdown");
    const bobSees = nextState(bob, (v) => v.state.phase === "countdown");
    alice.emit("match:ready", code);
    bob.emit("match:ready", code);
    await Promise.all([aliceSees, bobSees]);
  });

  it("ends the match for both when one player forfeits", async () => {
    const code = await newMatch();
    const alice = await connect(ALICE, "Alice");
    const bob = await connect(BOB, "Bob");
    await join(alice, code);
    const b = joined(await join(bob, code));

    const countdown = nextState(bob, (v) => v.state.phase === "countdown");
    alice.emit("match:ready", code);
    bob.emit("match:ready", code);
    await countdown;

    const finished = nextState(bob, (v) => v.state.phase === "finished");
    alice.emit("match:forfeit", code);
    expect((await finished).state.winnerId).toBe(b.you);
  });

  it("doesn't treat closing one of two tabs as a disconnect", async () => {
    const code = await newMatch();
    const tab1 = await connect(ALICE, "Alice");
    const tab2 = await connect(ALICE, "Alice");
    const a = joined(await join(tab1, code));
    await join(tab2, code);
    const bob = await connect(BOB, "Bob");
    const seen = record(bob);
    await join(bob, code);

    const countdown = nextState(bob, (v) => v.state.phase === "countdown");
    tab1.emit("match:ready", code);
    bob.emit("match:ready", code);
    await countdown;

    tab1.disconnect();
    await wait(100); // checking that nothing happens, so a short wait is the only option
    expect(player(seen.at(-1), a.you)?.connected).toBe(true);

    const gone = nextState(bob, (v) => player(v, a.you)?.connected === false);
    tab2.disconnect();
    await gone;
  });

  it("undoes a join whose socket closed mid-join", async () => {
    const code = await newMatch();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const joinStarted = new Promise<void>((r) => (started = r));
    const realGetByCode = matches.getByCode.bind(matches);
    matches.getByCode = async (c) => {
      started(); // the server is now inside manager.join
      await gate;
      return realGetByCode(c);
    };

    const alice = await connect(ALICE, "Alice");
    alice.emit("match:join", code, () => {}); // never acked: the socket is gone by then
    await joinStarted; // disconnect only once the join is in progress
    alice.disconnect();
    await wait(50); // let the server see the disconnect before the join finishes
    release();
    matches.getByCode = realGetByCode;

    const b = joined(await join(await connect(BOB, "Bob"), code));
    expect(b.view.state.players.map((p) => p.id)).toEqual([b.you]);
  });

  it("ignores messages for a match this socket didn't join", async () => {
    const code = await newMatch();
    const alice = await connect(ALICE, "Alice");
    const bob = await connect(BOB, "Bob");
    const seen = record(bob);
    await join(alice, code);
    await join(bob, code);

    const otherTab = await connect(ALICE, "Alice"); // same player, but never joined
    otherTab.emit("match:ready", code);
    bob.emit("match:ready", code);
    await wait(100);
    expect(seen.at(-1)?.state.phase).toBe("waiting");
  });

  it("plays a signed-in user as their user id, named by their GitHub login", async () => {
    const code = await newMatch();
    const { userId, cookie } = await signIn("octocat");
    const result = joined(await join(await connect(ALICE, "Whatever", cookie), code));

    expect(result.you).toBe(userPlayerId(userId));
    expect(player(result.view, result.you)?.name).toBe("octocat");
  });

  it("keeps a guest who signs in mid-match as that match's player", async () => {
    const code = await newMatch();
    const alice = await connect(ALICE, "Alice");
    const guest = joined(await join(alice, code));
    const bob = await connect(BOB, "Bob");
    const b = joined(await join(bob, code));
    const countdown = nextState(bob, (v) => v.state.phase === "countdown");
    alice.emit("match:ready", code);
    bob.emit("match:ready", code);
    await countdown; // too late for anyone new to join

    // Alice signs in (in another tab) and reloads the room: same guest token, now with a session.
    const { cookie } = await signIn("alice");
    alice.disconnect();
    const signedIn = await connect(ALICE, "Alice", cookie);
    const back = joined(await join(signedIn, code));
    expect(back.you).toBe(guest.you);
    expect(player(back.view, guest.you)?.connected).toBe(true);

    // And acts as that player: forfeiting ends the match with Bob as the winner.
    const finished = nextState(bob, (v) => v.state.phase === "finished");
    signedIn.emit("match:forfeit", code);
    expect((await finished).state.winnerId).toBe(b.you);
  });
});

describe("rate limits", () => {
  it("refuses handshakes from an IP once over the limit", async () => {
    const srv = await serverWith({ handshake: { capacity: 2, refillPerSec: 0.001 } });
    try {
      await connect(ALICE, "Alice", undefined, srv.url);
      await connect(ALICE, "Alice", undefined, srv.url);
      await expect(connect(ALICE, "Alice", undefined, srv.url)).rejects.toThrow(/Too many connections/);
    } finally {
      for (const s of clients) s.disconnect();
      clients.length = 0;
      await srv.close();
    }
  });

  it("acks match:join with an error once over the limit", async () => {
    const srv = await serverWith({ join: { capacity: 1, refillPerSec: 0.001 } });
    try {
      const alice = await connect(ALICE, "Alice", undefined, srv.url);
      await join(alice, "NOPE01"); // uses the only token, whatever the result
      const result = await join(alice, "NOPE01");
      expect(result).toEqual({ error: expect.stringMatching(/Slow down/) });
    } finally {
      for (const s of clients) s.disconnect();
      clients.length = 0;
      await srv.close();
    }
  });
});

