import type {
  Language,
  LeaderboardEntry,
  MatchHistoryPage,
  MatchInfo,
  Me,
  Problem,
  ProblemSummary,
  Submission,
  UserProfile,
} from "./types";

// In dev, Vite proxies /api to the server. In production set VITE_API_URL.
const BASE = import.meta.env.VITE_API_URL ?? "";

/** Starts GitHub sign-in. A full page navigation, not a fetch: it leaves the app for GitHub. */
export const signInUrl = `${BASE}/api/auth/github`;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status);
  return body as T;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export const api = {
  languages: () => request<Language[]>("/api/languages"),
  problems: () => request<ProblemSummary[]>("/api/problems"),
  problem: (slug: string) => request<Problem>(`/api/problems/${slug}`),
  /** Queues a submission; the response is just its id and status "queued". */
  /** Match submissions also need `matchCode` and the player's guest token. */
  submit: (
    body: { problemSlug: string; language: string; source: string; mode: "run" | "submit"; matchCode?: string },
    token?: string,
  ) =>
    request<Submission>("/api/submissions", {
      method: "POST",
      body: JSON.stringify(body),
      headers: token ? { "X-Guest-Token": token } : undefined,
    }),
  submission: (id: string) => request<Submission>(`/api/submissions/${id}`),
  /** Creates a duel room with a random problem; returns its invite code. */
  createMatch: () => request<{ code: string }>("/api/matches", { method: "POST" }),
  match: (code: string) => request<MatchInfo>(`/api/matches/${encodeURIComponent(code)}`),
  me: () => request<Me>("/api/me"),
  logout: () => request<void>("/api/auth/logout", { method: "POST" }),
  /** Claims this browser's guest matches for the signed-in user. */
  linkGuest: (token: string) =>
    request<void>("/api/me/link-guest", { method: "POST", headers: { "X-Guest-Token": token } }),
  user: (login: string) => request<UserProfile>(`/api/users/${encodeURIComponent(login)}`),
  userMatches: (login: string, before?: string) => {
    const qs = before ? `?${new URLSearchParams({ before })}` : "";
    return request<MatchHistoryPage>(`/api/users/${encodeURIComponent(login)}/matches${qs}`);
  },
  /** Top 50 users with at least one rated match. */
  leaderboard: () => request<LeaderboardEntry[]>("/api/leaderboard"),
};

const isFinished = (s: Submission) => s.status === "done" || s.status === "failed";
const POLL_MS = 1000;
const MAX_POLL_ERRORS = 5;

/**
 * Follows a submission until it is done or failed, calling onUpdate on every
 * change. Uses the server's event stream, and falls back to polling if the
 * stream can't be opened or drops.
 */
export function watchSubmission(
  id: string,
  onUpdate: (s: Submission) => void,
  signal?: AbortSignal,
): Promise<Submission> {
  return new Promise((resolve, reject) => {
    const events = new EventSource(`${BASE}/api/submissions/${id}/events`);
    let poll: ReturnType<typeof setTimeout> | undefined;
    let pollErrors = 0;
    let settled = false;

    const stop = () => {
      settled = true;
      events.close();
      clearTimeout(poll);
    };
    const handle = (s: Submission) => {
      if (settled) return;
      onUpdate(s);
      if (isFinished(s)) {
        stop();
        resolve(s);
      }
    };
    const pollOnce = () => {
      api
        .submission(id)
        .then((s) => {
          pollErrors = 0;
          handle(s);
        })
        .catch((e: Error) => {
          if (++pollErrors >= MAX_POLL_ERRORS) {
            stop();
            reject(e);
          }
        })
        .finally(() => {
          if (!settled) poll = setTimeout(pollOnce, POLL_MS);
        });
    };

    events.onmessage = (e) => handle(JSON.parse(e.data) as Submission);
    events.onerror = () => {
      // EventSource would keep reconnecting on its own; polling is simpler to reason about.
      if (settled || poll) return;
      events.close();
      pollOnce();
    };
    signal?.addEventListener("abort", () => {
      stop();
      reject(new DOMException("Stopped watching submission", "AbortError"));
    });
  });
}
