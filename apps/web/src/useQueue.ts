import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { io, type Socket } from "socket.io-client";
import { guestName, guestToken } from "./guest";
import type { ClientToServerEvents, QueueStatus, ServerToClientEvents } from "./types";

type QueueSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export type QueueState =
  | { kind: "idle" }
  | { kind: "joining" }
  | { kind: "searching"; waitedMs: number; window: number }
  | { kind: "error"; message: string };

export interface UseQueue {
  state: QueueState;
  find: () => void;
  cancel: () => void;
}

/** Searching with no queue:status for this long → assume we've left the queue. */
const STALE_MS = 3000;

/**
 * The rated queue over its own socket. Every tab of the user hears status and matched,
 * so a tab that didn't press Find still shows the search and follows the match.
 * `enabled` false (guests) opens no socket.
 */
export function useQueue(enabled = true): UseQueue {
  const [state, setStateRaw] = useState<QueueState>({ kind: "idle" });
  // Socket handlers are set up once, so they read the current state from a ref, not a stale closure.
  const stateRef = useRef<QueueState>(state);
  const socketRef = useRef<QueueSocket | null>(null);
  const lastStatusAt = useRef(0);
  /** Bumped by every find() and cancel(): an ack for an older request is ignored. */
  const requestId = useRef(0);
  // useNavigate's identity can change between renders; a ref stops the socket reconnecting when it does.
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const setState = useCallback((next: QueueState) => {
    stateRef.current = next;
    setStateRaw(next);
  }, []);

  const searching = useCallback(
    (status: QueueStatus | null) => {
      lastStatusAt.current = Date.now();
      // status is null while our match is being seated: keep the numbers we had.
      const prev = stateRef.current;
      const s = status ?? (prev.kind === "searching" ? prev : { waitedMs: 0, window: 0 });
      setState({ kind: "searching", waitedMs: s.waitedMs, window: s.window });
    },
    [setState],
  );

  const join = useCallback(async () => {
    const socket = socketRef.current;
    if (!socket) return;
    const id = requestId.current;
    try {
      const result = await socket.emitWithAck("queue:join");
      if (id !== requestId.current) return; // cancelled, or a newer find() is in flight
      if ("ok" in result) return searching(result.status);
      if (result.code) return navigateRef.current(`/duel/${result.code}`);
      if (result.error === "Cancelled") return setState({ kind: "idle" }); // not an error
      setState({ kind: "error", message: result.error });
    } catch {
      if (id === requestId.current) setState({ kind: "error", message: "Could not join the queue" });
    }
  }, [searching, setState]);

  useEffect(() => {
    if (!enabled) return;
    const socket: QueueSocket = io({
      auth: { token: guestToken(), name: guestName() ?? "Guest" },
      transports: ["websocket"],
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      lastStatusAt.current = Date.now(); // give the rejoin time before the stale check runs
      const { kind } = stateRef.current;
      // Rejoin after a reconnect. This also handles find() being pressed while we were offline.
      if (kind === "joining" || kind === "searching") void join();
    });
    socket.on("queue:status", searching); // reaches every tab of this user
    socket.on("queue:matched", ({ code }) => navigateRef.current(`/duel/${code}`));

    const staleTimer = setInterval(() => {
      if (stateRef.current.kind !== "searching" || !socket.connected) return;
      if (Date.now() - lastStatusAt.current > STALE_MS) setState({ kind: "idle" });
    }, 1000);

    return () => {
      clearInterval(staleTimer);
      socket.disconnect(); // StrictMode: otherwise we'd hold two sockets
      socketRef.current = null;
    };
  }, [enabled, join, searching, setState]);

  const find = useCallback(() => {
    requestId.current++;
    setState({ kind: "joining" });
    if (socketRef.current?.connected) void join();
    // If we're offline, the connect handler sends the join.
  }, [join, setState]);

  const cancel = useCallback(() => {
    requestId.current++;
    socketRef.current?.emit("queue:leave");
    setState({ kind: "idle" }); // don't wait for the server
  }, [setState]);

  return { state, find, cancel };
}
