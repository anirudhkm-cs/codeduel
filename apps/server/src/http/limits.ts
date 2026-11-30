import { RateLimiter, type RateLimiterOptions } from "./rateLimit.js";

/** capacity = burst size; refillPerSec = sustained rate. */
const DEFAULTS = {
  api: { capacity: 120, refillPerSec: 2 }, // any /api request: 120/min
  submit: { capacity: 10, refillPerSec: 10 / 60 }, // 10 submissions/min per person
  submitIp: { capacity: 30, refillPerSec: 30 / 60 }, // 30/min per IP: a new guest token per request still hits this
  match: { capacity: 5, refillPerSec: 5 / 60 }, // 5 new matches/min
  signIn: { capacity: 10, refillPerSec: 10 / 60 }, // GitHub redirect + callback
  linkGuest: { capacity: 5, refillPerSec: 5 / 60 },
} satisfies Record<string, RateLimiterOptions>;

export type HttpLimitName = keyof typeof DEFAULTS;
export type HttpLimits = Record<HttpLimitName, RateLimiter> & { sweep(): void };

/** Tests pass overrides (tight limits, a fake clock); index.ts uses the defaults. */
export function createHttpLimits(
  overrides: Partial<Record<HttpLimitName, RateLimiterOptions>> = {},
): HttpLimits {
  const make = (name: HttpLimitName) => new RateLimiter(overrides[name] ?? DEFAULTS[name]);
  const limiters = {
    api: make("api"),
    submit: make("submit"),
    submitIp: make("submitIp"),
    match: make("match"),
    signIn: make("signIn"),
    linkGuest: make("linkGuest"),
  };
  return {
    ...limiters,
    sweep() {
      for (const limiter of Object.values(limiters)) limiter.sweep();
    },
  };
}
