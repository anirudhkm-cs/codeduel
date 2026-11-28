import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256 } from "../auth/identity.js";
import { createMatchSockets, type QueueJoinResult } from "../matches/socket.js";
import { MemoryMatchRepository, MemoryUserRepository, problems } from "../testing/fakes.js";
import { createMatchmaking } from "./socket.js";

let url: string;
let matches: MemoryMatchRepository;
let users: MemoryUserRepository;
let matchmaking: ReturnType<typeof createMatchmaking>;
let close: () => Promise<void>;
const clients: ClientSocket[] = [];

beforeEach(async () => {
  matches = new MemoryMatchRepository();
  users = new MemoryUserRepository();
  const httpServer = createServer();
  const { io, manager } = createMatchSockets(httpServer, { matches, users });
  // Not started: tests call queue.tick() themselves instead of waiting on timers.
  matchmaking = createMatchmaking(io, { problems, matches, users, manager });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
  close = () => new Promise((resolve) => io.close(() => resolve()));
});

afterEach(async () => {
  for (const socket of clients) socket.disconnect();
  clients.length = 0;
  await close();
});

/** A tab: signed in with `cookie`, else a guest. Returns once connected. */
async function connect(cookie?: string): Promise<ClientSocket> {
  const socket = connectClient(url, {
    auth: { token: "guest-token-0123456789", name: "Guest" },
    extraHeaders: cookie ? { cookie } : {},
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
  });
  clients.push(socket);
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
  });
}

async function signIn(login: string) {
  const user = await users.upsertFromGithub({ githubId: login.length, login, name: null, avatarUrl: null });
  const token = `session-${login}`;
  await users.createSession(user.id, sha256(token), new Date(Date.now() + 60_000));
  return { userId: user.id, cookie: `session=${token}`, tokenHash: sha256(token) };
}

const queueJoin = (socket: ClientSocket): Promise<QueueJoinResult> => socket.emitWithAck("queue:join");
const nextMatched = (socket: ClientSocket) =>
  new Promise<{ code: string }>((resolve) => socket.once("queue:matched", resolve));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("matchmaking sockets", () => {
  it("refuses guests", async () => {
    expect(await queueJoin(await connect())).toEqual({ error: "Sign in to play rated matches" });
  });

  it("refuses a tab whose session was signed out since it connected", async () => {
    const { cookie, tokenHash } = await signIn("alice");
    const tab = await connect(cookie);
    await users.deleteSession(tokenHash);
    expect(await queueJoin(tab)).toEqual({ error: "You've been signed out. Sign in again." });
  });

  it("queues a signed-in user with their rating's window", async () => {
    const { userId, cookie } = await signIn("alice");
    const result = await queueJoin(await connect(cookie));
    expect(result).toMatchObject({ ok: true, status: { waitedMs: expect.any(Number) } });
    expect(matchmaking.queue.status(userId)).not.toBeNull();
  });

  it("sends someone already in a match back to it", async () => {
    const { userId, cookie } = await signIn("alice");
    const tab = await connect(cookie);
    const { inviteCode } = await matches.create(1);
    await tab.emitWithAck("match:join", inviteCode);

    expect(await queueJoin(tab)).toEqual({ error: "You're already in a match", code: inviteCode });
    expect(matchmaking.queue.status(userId)).toBeNull();
  });

  it("pairs two users and tells every tab of each the same code", async () => {
    const alice = await signIn("alice");
    const bob = await signIn("bob");
    const aliceTabs = [await connect(alice.cookie), await connect(alice.cookie)];
    const bobTab = await connect(bob.cookie);
    await queueJoin(aliceTabs[0]!);
    await queueJoin(bobTab);

    const heard = Promise.all([...aliceTabs, bobTab].map(nextMatched));
    await matchmaking.queue.tick();
    const [a1, a2, b] = await heard;
    expect(a1!.code).toBeTruthy();
    expect([a2!.code, b!.code]).toEqual([a1!.code, a1!.code]);
  });

  it("honours a Cancel sent while the join is still checking the session", async () => {
    const { userId, cookie } = await signIn("alice");
    const tab = await connect(cookie);
    // Hold the lookup open until the Cancel has arrived.
    const getBySession = users.getBySession.bind(users);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    users.getBySession = async (hash) => {
      await gate;
      return getBySession(hash);
    };

    const ack = queueJoin(tab);
    tab.emit("queue:leave");
    await wait(20);
    release();

    expect(await ack).toEqual({ error: "Cancelled" });
    expect(matchmaking.queue.status(userId)).toBeNull();
  });

  it("keeps searching while another of the user's tabs is open", async () => {
    const { userId, cookie } = await signIn("alice");
    const searchingTab = await connect(cookie);
    const otherTab = await connect(cookie);
    await queueJoin(searchingTab);

    searchingTab.disconnect();
    await wait(20);
    expect(matchmaking.queue.status(userId)).not.toBeNull();

    otherTab.disconnect();
    await wait(20);
    expect(matchmaking.queue.status(userId)).toBeNull();
  });

  it("can search again after cancelling", async () => {
    const { userId, cookie } = await signIn("alice");
    const tab = await connect(cookie);
    await queueJoin(tab);
    tab.emit("queue:leave");
    await wait(20);
    expect(matchmaking.queue.status(userId)).toBeNull();

    expect(await queueJoin(tab)).toMatchObject({ ok: true });
    expect(matchmaking.queue.status(userId)).not.toBeNull();
  });

  it("drops a signed-out user from the queue so nobody is paired with them", async () => {
    const alice = await signIn("alice");
    const bob = await signIn("bob");
    const aliceTab = await connect(alice.cookie);
    const bobTab = await connect(bob.cookie);
    await queueJoin(aliceTab);
    await queueJoin(bobTab);

    await users.deleteSession(alice.tokenHash);
    matchmaking.signedOut(alice.tokenHash);

    let matched = false;
    aliceTab.once("queue:matched", () => (matched = true));
    bobTab.once("queue:matched", () => (matched = true));
    await matchmaking.queue.tick();
    await wait(20);

    expect(matched).toBe(false);
    expect(matchmaking.queue.status(alice.userId)).toBeNull();
    expect(await queueJoin(aliceTab)).toEqual({ error: "You've been signed out. Sign in again." });
  });

  it("keeps the user queued when another session is still open", async () => {
    const alice = await signIn("alice");
    const tab = await connect(alice.cookie);
    const token2 = "session-alice-2";
    await users.createSession(alice.userId, sha256(token2), new Date(Date.now() + 60_000));
    const otherBrowser = await connect(`session=${token2}`);
    await queueJoin(tab);

    matchmaking.signedOut(alice.tokenHash);
    expect(matchmaking.queue.status(alice.userId)).not.toBeNull();
    expect(await queueJoin(otherBrowser)).toMatchObject({ ok: true }); // still signed in there
  });

  it("keeps one entry, and the original wait, when two tabs press Find", async () => {
    const { userId, cookie } = await signIn("alice");
    const [a, b] = [await connect(cookie), await connect(cookie)];
    await queueJoin(a);
    const before = matchmaking.queue.status(userId)!;
    await wait(20);
    await Promise.all([queueJoin(a), queueJoin(b)]);

    // Still the first entry: the wait kept counting instead of starting over.
    expect(matchmaking.queue.status(userId)!.waitedMs).toBeGreaterThanOrEqual(before.waitedMs + 20);
    // And only one: a tick doesn't pair her with herself.
    let matched = false;
    a.once("queue:matched", () => (matched = true));
    await matchmaking.queue.tick();
    await wait(20);
    expect(matched).toBe(false);
  });

  it("stops the search for every tab when another tab cancels", async () => {
    const { userId, cookie } = await signIn("alice");
    const searchingTab = await connect(cookie);
    const otherTab = await connect(cookie);
    await queueJoin(searchingTab);

    otherTab.emit("queue:leave");
    await wait(20);
    expect(matchmaking.queue.status(userId)).toBeNull();
  });
});
