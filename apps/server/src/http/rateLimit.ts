import type { Request, RequestHandler } from "express";

export interface RateLimiterOptions {
  /** Most tokens a bucket holds, so the biggest burst allowed. */
  capacity: number;
  /** Tokens added back per second. */
  refillPerSec: number;
  /** Clock in ms. Tests pass a fake one. */
  now?: () => number;
}

export type TakeResult = { ok: true } | { ok: false; retryAfterMs: number };

/** Token bucket per key (an IP, a user id...). Every bucket starts full. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly now: () => number;

  constructor(opts: RateLimiterOptions) {
    this.capacity = opts.capacity;
    this.refillPerSec = opts.refillPerSec;
    this.now = opts.now ?? Date.now;
  }

  take(key: string): TakeResult {
    const now = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, at: now };

    // Refill for the time since we last looked, up to capacity.
    const elapsedSec = (now - bucket.at) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSec);
    bucket.at = now;
    this.buckets.set(key, bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true };
    }

    // Time until the bucket is back up to one whole token.
    const retryAfterMs = Math.ceil(((1 - bucket.tokens) / this.refillPerSec) * 1000);
    return { ok: false, retryAfterMs };
  }

  /** Drop buckets that would be full by now. A new bucket starts full anyway, so nothing changes. */
  sweep(): void {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      const elapsedSec = (now - bucket.at) / 1000;
      if (bucket.tokens + elapsedSec * this.refillPerSec >= this.capacity) {
        this.buckets.delete(key);
      }
    }
  }

  /** Number of buckets in memory, for tests. */
  get size(): number {
    return this.buckets.size;
  }
}

export interface RateLimitOptions {
  limiter: RateLimiter;
  /** Which bucket this request uses. Return null to skip limiting (e.g. health checks). */
  key: (req: Request) => string | null;
  /** The error text, given the whole seconds until a retry can succeed. */
  message: (retryAfterSec: number) => string;
}

export function rateLimit({ limiter, key, message }: RateLimitOptions): RequestHandler {
  return (req, res, next) => {
    const k = key(req);
    if (k === null) {
      next();
      return;
    }

    const result = limiter.take(k);
    if (result.ok) {
      next();
      return;
    }

    const sec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    res.set("Retry-After", String(sec));
    res.status(429).json({ error: message(sec) });
  };
}

