import { z } from "zod";

// "" from `KEY=` in .env means "not set"
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().default("postgres://codeduel:codeduel@localhost:5432/codeduel"),
  EXECUTOR: z.enum(["local", "judge0"]).default("local"),
  JUDGE0_URL: z.string().url().default("http://localhost:2358"),
  JUDGE0_AUTH_TOKEN: optionalString,
  // Unset = same-origin (prod, or dev through the Vite proxy): no CORS middleware at all
  CORS_ORIGIN: optionalString,
  REDIS_URL: z.string().default("redis://localhost:6379"),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  GITHUB_CLIENT_ID: optionalString,
  GITHUB_CLIENT_SECRET: optionalString,
  GITHUB_CALLBACK_URL: z.string().url().default("http://localhost:5173/api/auth/github/callback"),
  // Path to apps/web/dist. When set, Express serves it with an SPA fallback
  WEB_DIST: optionalString,
  // Proxy hops in front of the API (1 behind Caddy). Express needs it for req.ip
  // (rate limiting) and to know the request was HTTPS
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = schema.parse(env);
  if (config.NODE_ENV === "production") {
    if (config.EXECUTOR === "local") {
      throw new Error(
        "EXECUTOR=local runs untrusted code on the host and is not allowed in production. Use EXECUTOR=judge0.",
      );
    }
    if (!config.GITHUB_CLIENT_ID || !config.GITHUB_CLIENT_SECRET) {
      throw new Error("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required in production.");
    }
    if (!config.GITHUB_CALLBACK_URL.startsWith("https://")) {
      throw new Error("GITHUB_CALLBACK_URL must be https in production.");
    }
    if (config.TRUST_PROXY === 0) {
      throw new Error("Set TRUST_PROXY (1 behind Caddy) in production.");
    }
  }
  return config;
}
