import { RateLimiter, type RateLimiterOptions } from "../http/rateLimit.js";

const DEFAULTS = {
  handshake: { capacity: 20, refillPerSec: 20 / 60 }, // new connections per IP: 20/min
  join: { capacity: 10, refillPerSec: 1 }, // match:join hits the DB
  action: { capacity: 20, refillPerSec: 2 }, // match:ready / match:forfeit
  queue: { capacity: 5, refillPerSec: 5 / 60 }, // queue:join hits the DB
} satisfies Record<string, RateLimiterOptions>;

export type SocketLimitName = keyof typeof DEFAULTS;
export type SocketLimits = Record<SocketLimitName, RateLimiter> & { sweep(): void };

export function createSocketLimits(
  overrides: Partial<Record<SocketLimitName, RateLimiterOptions>> = {},
): SocketLimits {
  const make = (name: SocketLimitName) => new RateLimiter(overrides[name] ?? DEFAULTS[name]);
  const limiters = { handshake: make("handshake"), join: make("join"), action: make("action"), queue: make("queue") };
  return {
    ...limiters,
    sweep() {
      for (const limiter of Object.values(limiters)) limiter.sweep();
    },
  };
}

/**
 * True when this socket is over the limit, so the caller should return.
 * If the event has an ack, it gets an error; otherwise the event is just dropped.
 */
export function limited(limiter: RateLimiter, socket: { id: string }, ack?: unknown): boolean {
  const result = limiter.take(socket.id);
  if (result.ok) return false;
  if (typeof ack === "function") {
    const sec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    ack({ error: `Slow down. Try again in ${sec}s.` });
  }
  return true;
}
