import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type CookieOptions, type Request } from "express";
import { wrap } from "../http/wrap.js";
import { guestTokenSchema, playerIdFor } from "../matches/identity.js";
import type { GithubProfile, UserRecord, UserRepository } from "../users/repository.js";
import type { GithubOAuth } from "./github.js";
import { sha256 } from "./identity.js";

const STATE_COOKIE = "oauth_state";
export const SESSION_COOKIE = "session";
const STATE_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

export interface AuthDeps {
  users: UserRepository;
  github?: GithubOAuth;
  secureCookies?: boolean;
  onSignedOut?: (sessionHash: string) => void;
}

export async function currentUser(users: UserRepository, req: Request): Promise<UserRecord | null> {
  const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
  return token ? users.getBySession(sha256(token)) : null;
}

export function authRoutes(deps: AuthDeps): Router {
  const router = Router();
  const cookie: CookieOptions = { httpOnly: true, sameSite: "lax", secure: deps.secureCookies ?? false, path: "/" };

  router.get("/auth/github", (_req, res) => {
    if (!deps.github) {
      res.status(503).json({ error: "GitHub sign-in isn't configured" });
      return;
    }
    const state = randomBytes(16).toString("hex");
    res.cookie(STATE_COOKIE, state, { ...cookie, maxAge: STATE_TTL_MS });
    res.redirect(deps.github.authorizeUrl(state));
  });

  router.get(
    "/auth/github/callback",
    wrap(async (req, res) => {
      const { code, state, error } = req.query;
      const expected = req.cookies?.[STATE_COOKIE] as string | undefined;
      res.clearCookie(STATE_COOKIE, cookie); 

      if (error === "access_denied") return res.redirect("/");
      if (!deps.github) return res.status(503).json({ error: "GitHub sign-in isn't configured" });
      if (typeof code !== "string" || typeof state !== "string" || !expected || !safeEqual(state, expected)) {
        return res.status(400).json({ error: "Invalid sign-in state. Please try again." });
      }

      let profile: GithubProfile;
      try {
        profile = await deps.github.profileFor(code);
      } catch (err) {
        console.error("GitHub sign-in failed", err);
        return res.status(502).json({ error: "GitHub sign-in failed. Please try again." });
      }
      const user = await deps.users.upsertFromGithub(profile);

      const token = randomBytes(32).toString("hex");
      await deps.users.createSession(user.id, sha256(token), new Date(Date.now() + SESSION_TTL_MS));
      res.cookie(SESSION_COOKIE, token, { ...cookie, maxAge: SESSION_TTL_MS });
      res.redirect("/");
    }),
  );

  router.get(
    "/me",
    wrap(async (req, res) => {
      const user = await currentUser(deps.users, req);
      if (!user) {
        res.status(401).json({ error: "Not signed in" });
        return;
      }
      res.json({ id: user.id, login: user.login, name: user.name, avatarUrl: user.avatarUrl, rating: user.rating });
    }),
  );

  router.post(
    "/auth/logout",
    wrap(async (req, res) => {
      const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
      if (token) {
        const hash = sha256(token);
        await deps.users.deleteSession(hash);
        deps.onSignedOut?.(hash);
      }
      res.clearCookie(SESSION_COOKIE, cookie);
      res.status(204).end();
    }),
  );

  router.post(
    "/me/link-guest",
    wrap(async (req, res) => {
      const user = await currentUser(deps.users, req);
      if (!user) return res.status(401).json({ error: "Not signed in" });
      const token = guestTokenSchema.safeParse(req.header("X-Guest-Token"));
      if (!token.success) return res.status(400).json({ error: "Missing or invalid guest token" });

      const owner = await deps.users.linkPlayer(playerIdFor(token.data), user.id);
      if (owner !== user.id) return res.status(409).json({ error: "That guest is already linked to another account" });
      res.status(204).end();
    }),
  );

  return router;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
