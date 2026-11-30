import type { Server as HttpServer } from "node:http";
import { parse as parseCookies } from "cookie";
import { Server } from "socket.io";
import { z } from "zod";
import { resolveIdentity, sha256 } from "../auth/identity.js";
import { SESSION_COOKIE } from "../auth/routes.js";
import type { QueueStatus } from "../matchmaking/queue.js";
import { clientIp } from "../http/clientIp.js";
import type { UserRepository } from "../users/repository.js";
import { guestTokenSchema } from "./identity.js";
import { ManagerDeps, MatchManager, type MatchView } from "./manager.js";
import type { MatchRepository } from "./repository.js";
import { createSocketLimits, limited, type SocketLimits } from "./socketLimits.js";

export type JoinResult = { you: string; view: MatchView } | { error: string };

export type QueueJoinResult =
  | { ok: true; status: QueueStatus | null }
  | { error: string; code?: string };

export interface ClientToServerEvents {
  "match:join": (code: string, ack: (result: JoinResult) => void) => void;
  "match:ready": (code: string) => void;
  "match:forfeit": (code: string) => void;
  "queue:join": (ack: (result: QueueJoinResult) => void) => void;
  "queue:leave": () => void;
}

export interface ServerToClientEvents {
  "match:state": (view: MatchView) => void;
  "queue:status": (status: QueueStatus) => void;
  "queue:matched": (match: { code: string }) => void;
}

export interface SocketData {
  /** The id to join a new match as. */
  playerId: string;
  /** Every id this person may already be playing as (see Identity.playerIds). */
  playerIds: string[];
  name: string;
  /** Matches this socket has joined → the player id it plays as there. */
  codes: Map<string, string>;
  /** Signed-in user's id, or null for a guest. Fixed at the handshake. */
  userId: string | null;
  /** sha256 of the session cookie, so later events can check the session still exists. */
  sessionHash: string | null;
}

export type MatchServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

const authSchema = z.object({
  token: guestTokenSchema.optional(),
  name: z.string().trim().min(1).max(24).optional(),
});

const room = (code: string) => `match:${code}`;
const normalise = (code: string) => code.trim().toUpperCase();
/**
 * Translates between sockets and the match manager. Match rules live in the
 * manager and the state machine; this layer only checks who is asking and
 * relays messages. The secret guest token never leaves the handshake.
 */
export function createMatchSockets(
  httpServer: HttpServer,
  deps: {
    matches: MatchRepository;
    users: UserRepository;
    corsOrigin?: string;
    trustProxy?: number;
    onFinished?: ManagerDeps["onFinished"];
    /** Rate limiters; tests pass tight ones. */
    limits?: SocketLimits;
  },
) {
  const limits = deps.limits ?? createSocketLimits();
  const io: MatchServer = new Server(httpServer, {
    cors: { origin: deps.corsOrigin ?? false },
    // CORS doesn't apply to WebSockets, so check the Origin ourselves: a browser always sends
    // one, and it must be CORS_ORIGIN or, when that's unset, this server's own host.
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      if (!origin) return callback(null, true); // not a browser (tests, scripts)
      const allowed = deps.corsOrigin ? origin === deps.corsOrigin : hostOf(origin) === req.headers.host;
      callback(null, allowed);
    },
  });

  // The manager announces; we broadcast to everyone in that match's room.
  const manager = new MatchManager({
    matches: deps.matches,
    onChange: (view) => io.to(room(view.code)).emit("match:state", view),
    onFinished: deps.onFinished,
  });

  // Open sockets per `${code}:${playerId}`, so closing one of two tabs isn't a disconnect.
  const connections = new Map<string, number>();

  /** Tells the manager a player left, but only once their last socket for that match has gone. */
  const leave = (code: string, playerId: string) => {
    const key = `${code}:${playerId}`;
    const left = (connections.get(key) ?? 0) - 1;
    if (left > 0) {
      connections.set(key, left);
      return;
    }
    connections.delete(key);
    manager.disconnect(code, playerId);
  };

  // Before auth, so a flood of connections never reaches the database.
  io.use((socket, next) => {
    const ip = clientIp(socket.handshake.address, socket.handshake.headers["x-forwarded-for"], deps.trustProxy ?? 0);
    if (limits.handshake.take(ip).ok) return next();
    next(new Error("Too many connections. Try again shortly."));
  });

  io.use(async (socket, next) => {
    const parsed = authSchema.safeParse(socket.handshake.auth ?? {});
    if (!parsed.success) return next(new Error("Invalid guest token or name"));

    try {
      // The browser sends cookies on the handshake request. No header means a guest.
      const header = socket.handshake.headers.cookie;
      const cookies = header ? parseCookies(header) : {};

      const sessionToken = cookies[SESSION_COOKIE];
      const identity = await resolveIdentity(deps.users, { sessionToken, guestToken: parsed.data.token });
      if (!identity) return next(new Error("Sign in or send a guest token"));

      // Signed in: the GitHub login is the name, whatever the client sent.
      const name = identity.user?.login ?? parsed.data.name;
      if (!name) return next(new Error("A display name is required"));

      socket.data = {
        playerId: identity.playerId,
        playerIds: identity.playerIds,
        name,
        codes: new Map(),
        userId: identity.user?.id ?? null,
        sessionHash: identity.user && sessionToken ? sha256(sessionToken) : null,
      };
      next();
    } catch (err) {
      console.error("socket auth failed", err);
      next(new Error("Could not check who you are"));
    }
  });

  io.on("connection", (socket) => {
    // Payloads come from the client, so check their shapes despite the types.
    socket.on("match:join", async (code, ack) => {
      if (typeof ack !== "function") return;
      if (limited(limits.join, socket, ack)) return;
      if (typeof code !== "string") return ack({ error: "Invalid code" });

      try {
        // A match keeps the id it was joined with: a guest who signed in since is still its player.
        const playerId = manager.playerIn(code, socket.data.playerIds) ?? socket.data.playerId;
        const result = await manager.join(code, playerId, socket.data.name);
        if ("error" in result) return ack({ error: result.error });
        const view = result;

        // The tab closed while we were joining: its disconnect handler saw no codes and
        // did nothing, so undo the join here unless another tab is still connected.
        if (!socket.connected) {
          if (!connections.has(`${view.code}:${playerId}`)) manager.disconnect(view.code, playerId);
          return;
        }

        socket.join(room(view.code));
        if (!socket.data.codes.has(view.code)) {
          socket.data.codes.set(view.code, playerId);
          const key = `${view.code}:${playerId}`;
          connections.set(key, (connections.get(key) ?? 0) + 1);
        }
        ack({ you: playerId, view });
      } catch (err) {
        console.error("match:join failed", err);
        ack({ error: "Could not join match" });
      }
    });

    // Only for matches this socket joined, not just any match the player is in.
    socket.on("match:ready", (code) => {
      if (limited(limits.action, socket)) return;
      if (typeof code !== "string") return;
      const key = normalise(code);
      const playerId = socket.data.codes.get(key);
      if (playerId) manager.ready(key, playerId);
    });

    socket.on("match:forfeit", (code) => {
      if (limited(limits.action, socket)) return;
      if (typeof code !== "string") return;
      const key = normalise(code);
      const playerId = socket.data.codes.get(key);
      if (playerId) manager.forfeit(key, playerId);
    });

    socket.on("disconnect", () => {
      for (const [code, playerId] of socket.data.codes) leave(code, playerId);
    });
  });

  return { io, manager, limits };
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}
