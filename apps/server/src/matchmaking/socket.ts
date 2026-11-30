import { userPlayerId } from "../auth/identity.js";
import type { MatchManager } from "../matches/manager.js";
import type { MatchRepository } from "../matches/repository.js";
import type { MatchServer } from "../matches/socket.js";
import { limited, type SocketLimits } from "../matches/socketLimits.js";
import type { ProblemRepository } from "../problems/repository.js";
import type { UserRepository } from "../users/repository.js";
import { MatchmakingQueue, TICK_MS } from "./queue.js";

export const userRoom = (userId: string) => `user:${userId}`;

export function createMatchmaking(
  io: MatchServer,
  deps: {
    problems: ProblemRepository;
    matches: MatchRepository;
    users: UserRepository;
    manager: MatchManager;
    limits: SocketLimits;
  },
) {
  /** Users who are searching (in the queue or being seated), for queue:status. */
  const searching = new Set<string>();
  /**
   * userId → how many times they've pressed Cancel. queue:join compares it before and after
   * its database lookup, so a Cancel that arrives during the lookup isn't undone by it.
   */
  const cancels = new Map<string, number>();

  const queue = new MatchmakingQueue({
    problems: deps.problems,
    matches: deps.matches,
    manager: deps.manager,
    onMatched: (userId, code) => {
      searching.delete(userId);
      io.to(userRoom(userId)).emit("queue:matched", { code });
    },
  });

  const stopSearching = (userId: string) => {
    searching.delete(userId);
    queue.leave(userId);
  };

  io.on("connection", (socket) => {
    const { userId } = socket.data;
    // Every tab joins its user's room, so all of them hear status and matched.
    if (userId) socket.join(userRoom(userId));

    socket.on("queue:join", async (ack) => {
      if (typeof ack !== "function") return;
      if (limited(deps.limits.queue, socket, ack)) return;
      if (!userId) return ack({ error: "Sign in to play rated matches" });
      if (!socket.data.sessionHash) return ack({ error: "You've been signed out. Sign in again." });

      const cancelsBefore = cancels.get(userId) ?? 0;
      try {
        // Checks the session is still live and reads the current rating in one query.
        const user = await deps.users.getBySession(socket.data.sessionHash);
        if (!user || user.id !== userId) return ack({ error: "You've been signed out. Sign in again." });
        if (!socket.connected) return; // the tab closed while we were waiting on the database
        // Signed out (signedOut below) while we were waiting on the database.
        if (!socket.data.sessionHash) return ack({ error: "You've been signed out. Sign in again." });
        if ((cancels.get(userId) ?? 0) !== cancelsBefore) return ack({ error: "Cancelled" });

        const code = deps.manager.unfinishedMatchFor(socket.data.playerIds);
        if (code) return ack({ error: "You're already in a match", code });

        queue.join({ userId, playerId: userPlayerId(userId), name: user.login, rating: user.rating });
        searching.add(userId);
        ack({ ok: true, status: queue.status(userId) });
      } catch (err) {
        console.error("queue:join failed", err);
        ack({ error: "Could not join the queue" });
      }
    });

    // One queue entry per user, so Cancel in any tab cancels for all of them.
    socket.on("queue:leave", () => {
      if (!userId || !socket.data.sessionHash) return;
      cancels.set(userId, (cancels.get(userId) ?? 0) + 1);
      stopSearching(userId);
    });

    socket.on("disconnect", () => {
      if (!userId) return;
      // By "disconnect" this socket has left its rooms: only the user's other tabs are left.
      if (io.sockets.adapter.rooms.get(userRoom(userId))?.size) return;
      cancels.delete(userId);
      if (searching.has(userId)) stopSearching(userId); // their last tab closed
    });
  });

  let statusTimer: ReturnType<typeof setInterval> | null = null;

  return {
    queue,
    start() {
      queue.start();
      statusTimer ??= setInterval(() => {
        for (const userId of searching) {
          const status = queue.status(userId); // null while their match is being seated
          if (status) io.to(userRoom(userId)).emit("queue:status", status);
        }
      }, TICK_MS);
    },
    stop() {
      queue.stop();
      if (statusTimer) clearInterval(statusTimer);
      statusTimer = null;
    },
    /**
     * A session was logged out: its sockets stop acting signed in. Their user leaves the
     * queue unless a tab under another of their sessions is still open. A match already
     * running keeps its seat, which was fixed when it started.
     */
    signedOut(sessionHash: string) {
      const affected = new Set<string>();
      for (const socket of io.sockets.sockets.values()) {
        const { userId } = socket.data;
        if (!userId || socket.data.sessionHash !== sessionHash) continue;
        socket.data.sessionHash = null; // queue:join now refuses
        socket.leave(userRoom(userId)); // no more queue:status / queue:matched here
        affected.add(userId);
      }
      for (const userId of affected) {
        // Still has a tab under another session: that one is signed in, keep their place.
        if (io.sockets.adapter.rooms.get(userRoom(userId))?.size) continue;
        cancels.delete(userId);
        stopSearching(userId);
      }
    },
  };
}
