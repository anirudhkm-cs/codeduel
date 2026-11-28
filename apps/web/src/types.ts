// Mirrors the API's response shapes.

export type Difficulty = "easy" | "medium" | "hard";

export type Verdict =
  | "accepted"
  | "wrong_answer"
  | "time_limit_exceeded"
  | "memory_limit_exceeded"
  | "runtime_error"
  | "compile_error"
  | "internal_error";

export interface Language {
  id: string;
  label: string;
  monaco: string;
  starter: string;
}

export interface ProblemSummary {
  id: number;
  slug: string;
  title: string;
  difficulty: Difficulty;
}

export interface Problem extends ProblemSummary {
  statementMd: string;
  timeLimitMs: number;
  memoryLimitKb: number;
  samples: { input: string; output: string }[];
}

export interface TestResult {
  ordinal: number;
  verdict: Verdict;
  timeMs: number | null;
  isSample: boolean;
  input?: string;
  expectedOutput?: string;
  actualOutput?: string;
  stderr?: string;
}

export type SubmissionStatus = "queued" | "running" | "done" | "failed";

/** GET /api/submissions/:id and each event on its /events stream. */
export interface Submission {
  id: string;
  mode: "run" | "submit";
  status: SubmissionStatus;
  result?: JudgeResult;
  error?: string;
}

export interface JudgeResult {
  verdict: Verdict;
  passed: number;
  total: number;
  maxTimeMs: number | null;
  compileOutput?: string;
  tests: TestResult[];
}

// Duels (Milestone 3). Mirrors apps/server/src/matches/{state,manager,socket}.ts.

export type MatchPhase = "waiting" | "countdown" | "active" | "finished";

export interface PlayerState {
  /** Public id (a hash of the player's secret token). */
  id: string;
  name: string;
  ready: boolean;
  connected: boolean;
  /** When a disconnected player forfeits (server clock); null while connected. */
  forfeitsAt: number | null;
  passed: number;
  total: number;
}

export interface MatchState {
  phase: MatchPhase;
  players: PlayerState[];
  /** Server clock, ms since epoch. */
  startsAt: number | null;
  endsAt: number | null;
  /** Set for matches made by the queue: both players must arrive by then. */
  arriveBy: number | null;
  winnerId: string | null;
  endReason: "solved" | "timeout" | "forfeit" | "no_show" | "aborted" | null;
}

/** Every match:state broadcast and the join ack carry this. */
export interface MatchView {
  code: string;
  state: MatchState;
  /** The server's clock when this was sent, for working out our clock offset. */
  serverNow: number;
}

export type JoinResult = { you: string; view: MatchView } | { error: string };

export interface ClientToServerEvents {
  "match:join": (code: string, ack: (result: JoinResult) => void) => void;
  "match:ready": (code: string) => void;
  "match:forfeit": (code: string) => void;
}

export interface ServerToClientEvents {
  "match:state": (view: MatchView) => void;
}

/** GET /api/matches/:code. Not the same as MatchView (the socket payload). */
export interface MatchInfo {
  code: string;
  phase: MatchPhase;
  startsAt: number | null;
  endsAt: number | null;
  winnerId: string | null;
  endReason: MatchState["endReason"];
  /** Only once the match is active or finished. */
  problem?: Pick<ProblemSummary, "slug" | "title" | "difficulty">;
}


// Accounts (Milestone 4). Mirrors apps/server/src/users/repository.ts and users/routes.ts.

/** GET /api/users/:login */
export interface UserProfile {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  rating: number;
  ratedMatches: number;
}

/** One finished match, from the profile owner's side. */
export interface MatchHistoryEntry {
  matchId: string;
  /** ISO string. */
  endedAt: string;
  problemSlug: string;
  problemTitle: string;
  opponentName: string;
  /** Null when the opponent was a guest: there's no profile to link to. */
  opponentLogin: string | null;
  result: "won" | "lost" | "draw";
  reason: "solved" | "timeout" | "forfeit";
  /** Null for unrated matches. */
  ratingChange: number | null;
}

/** GET /api/users/:login/matches */
export interface MatchHistoryPage {
  matches: MatchHistoryEntry[];
  /** Pass back as `before` for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface LeaderboardEntry {
  rank: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  rating: number;
  ratedMatches: number;
}

export type Me = { id: string; login: string; name: string | null; avatarUrl: string | null; rating: number };

export interface QueueStatus {
  waitedMs: number;
  /** The rating range we're currently searching (± this many points). */
  window: number;
}

export type QueueJoinResult =
  | { ok: true; status: QueueStatus | null }
  /** `code`: the unfinished match they're already in, to send them back to. */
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
