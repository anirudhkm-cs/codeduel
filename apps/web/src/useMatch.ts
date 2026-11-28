import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { guestName, guestToken } from "./guest";
import type { ClientToServerEvents, MatchView, ServerToClientEvents } from "./types";

type MatchSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface UseMatch {
  /** Latest state from the server; null until the join is answered. */
  view: MatchView | null;
  /** Your public player id, from the join ack. */
  you: string | null;
  /** Why we couldn't join or connect, if we couldn't. */
  error: string | null;
  /** serverNow - Date.now(): add it to Date.now() to get the server's time. */
  clockOffset: number;
  /** False while the socket is down; Socket.IO keeps retrying and we rejoin on connect. */
  connected: boolean;
  ready: () => void;
  forfeit: () => void;
}

/**
 * Joins a match over Socket.IO and keeps its live state. Rejoins on every
 * (re)connect, so a dropped connection picks up where it left off; the server
 * recognises us from the guest token.
 */
export function useMatch(code: string): UseMatch {
  const [view, setView] = useState<MatchView | null>(null);
  const [you, setYou] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clockOffset, setClockOffset] = useState(0);
  const [connected, setConnected] = useState(true);
  const socketRef = useRef<MatchSocket | null>(null);

  useEffect(() => {
    setView(null);
    setYou(null);
    setError(null);

    const update = (next: MatchView) => {
      setView(next);
      setClockOffset(next.serverNow - Date.now());
    };

    // No URL: connect to this page's origin. In dev, Vite proxies /socket.io to the API.
    const socket: MatchSocket = io({
      auth: { token: guestToken(), name: guestName() ?? "Guest" },
      transports: ["websocket"],
    });
    socketRef.current = socket;

    socket.on("connect", async () => {
      setConnected(true);
      try {
        const result = await socket.emitWithAck("match:join", code);
        if ("error" in result) {
          // On a rejoin, the match we were showing is gone (e.g. aborted by a restart): drop it.
          setView(null);
          setError(result.error);
          return;
        }
        setError(null);
        setYou(result.you);
        update(result.view);
      } catch {
        setError("Could not join the match");
      }
    });
    socket.on("match:state", update);
    socket.on("disconnect", () => setConnected(false));
    socket.on("connect_error", (err) => setError(err.message));

    // StrictMode runs effects twice in development: without this we'd hold two sockets,
    // and the server would count us as two tabs.
    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [code]);

  const ready = useCallback(() => socketRef.current?.emit("match:ready", code), [code]);
  const forfeit = useCallback(() => socketRef.current?.emit("match:forfeit", code), [code]);

  return { view, you, error, clockOffset, connected, ready, forfeit };
}

/**
 * The server's current time, refreshed every `intervalMs`.
 * Re-renders the calling component on every tick, so call it in a small leaf component.
 */
export function useServerNow(clockOffset: number, intervalMs = 250): number {
  // Lazy init: the first render already has the right time, with no 250ms wait.
  const [now, setNow] = useState(() => Date.now() + clockOffset);

  useEffect(() => {
    setNow(Date.now() + clockOffset); // apply a new offset right away, not on the next tick
    const id = setInterval(() => setNow(Date.now() + clockOffset), intervalMs);
    return () => clearInterval(id);
  }, [clockOffset, intervalMs]); // clockOffset changes on every broadcast

  return now;
}

