import { createMatch } from "../matches/create.js";
import type { MatchManager } from "../matches/manager.js";
import type { MatchRepository } from "../matches/repository.js";
import type { ProblemRepository } from "../problems/repository.js";
import { findPairs, searchWindow, type QueueEntry } from "./pairing.js";

export const TICK_MS = 1_000;

export interface Searcher {
  userId: string;
  /** userPlayerId(userId): rated matches are always played as the user. */
  playerId: string;
  /** Their GitHub login. */
  name: string;
  /** Read when they join the queue. */
  rating: number;
}

export interface QueueDeps {
  problems: ProblemRepository;
  matches: MatchRepository;
  manager: Pick<MatchManager, "seat" | "unfinishedMatchFor">;
  /** The socket layer (step 3) sends this to that user's tabs. */
  onMatched: (userId: string, code: string) => void;
  now?: () => number;
}

export interface QueueStatus {
  waitedMs: number;
  window: number;
}

interface Waiting {
  searcher: Searcher;
  joinedAt: number;
}

export class MatchmakingQueue {
  private readonly deps: QueueDeps;
  private readonly now: () => number;
  private readonly waiting = new Map<string, Waiting>();
  /** userIds whose match is being created and seated right now. */
  private readonly pairing = new Set<string>();
  /** Of those, the ones who pressed Cancel meanwhile: never put back in the queue. */
  private readonly cancelled = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(deps: QueueDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Joining again (another tab) keeps your place: the earlier joinedAt wins. */
  join(searcher: Searcher): void {
    // Already being seated (e.g. cancelled, then searched again): just undo the cancel.
    if (this.pairing.has(searcher.userId)) {
      this.cancelled.delete(searcher.userId);
      return;
    }
    const existing = this.waiting.get(searcher.userId);
    this.waiting.set(searcher.userId, {
      searcher,
      joinedAt: existing ? existing.joinedAt : this.now(),
    });
  }

  leave(userId: string): void {
    this.waiting.delete(userId);
    // Mid-pairing they're no longer in `waiting`; remember the cancel so a failed pairing
    // doesn't put them back. If the pairing succeeds, the match goes ahead: a player who
    // doesn't open the room by its arrival deadline makes it an unrated no-show.
    if (this.pairing.has(userId)) this.cancelled.add(userId);
  }

  /** For the "searching" screen: how long you've waited and your current rating range. */
  status(userId: string): QueueStatus | null {
    const entry = this.waiting.get(userId);
    if (!entry) return null;
    const waitedMs = Math.max(0, this.now() - entry.joinedAt);
    return { waitedMs, window: searchWindow(waitedMs) };
  }

  /** One pairing pass. Public so tests can call it directly; start() runs it every TICK_MS. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // Joined a private match since queueing: they're busy, so drop them.
      for (const [userId, w] of this.waiting) {
        if (this.deps.manager.unfinishedMatchFor([w.searcher.playerId])) this.waiting.delete(userId);
      }
      const entries: QueueEntry[] = [...this.waiting.values()].map((w) => ({
        userId: w.searcher.userId,
        rating: w.searcher.rating,
        joinedAt: w.joinedAt,
      }));

      for (const [a, b] of findPairs(entries, this.now())) {
        const wa = this.waiting.get(a.userId);
        const wb = this.waiting.get(b.userId);
        if (!wa || !wb) continue;

        // Take both out before any await, so a leave/join or another tick can't touch them mid-pairing.
        this.waiting.delete(a.userId);
        this.waiting.delete(b.userId);
        this.pairing.add(a.userId);
        this.pairing.add(b.userId);

        let code: string | null = null;
        try {
          code = await this.seat(wa, wb);
        } catch (err) {
          console.error("matchmaking: pairing failed", err);
          this.requeue(wa);
          this.requeue(wb);
        } finally {
          for (const id of [a.userId, b.userId]) {
            this.pairing.delete(id);
            this.cancelled.delete(id);
          }
        }

        // Outside the try: both are seated in a real match now, so a failure to tell
        // someone must not put them back in the queue.
        if (code) {
          for (const w of [wa, wb]) this.notify(w.searcher.userId, code);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Creates the match and seats both players; returns its code. All or nothing (see MatchManager.seat). */
  private async seat(a: Waiting, b: Waiting): Promise<string> {
    const record = await createMatch({ problems: this.deps.problems, matches: this.deps.matches });
    if (!record) throw new Error("no problems available");
    const code = record.inviteCode;

    const result = await this.deps.manager.seat(
      code,
      { id: a.searcher.playerId, name: a.searcher.name },
      { id: b.searcher.playerId, name: b.searcher.name },
    );
    if ("error" in result) throw new Error(`could not seat match ${code}: ${result.error}`);
    return code;
  }

  private notify(userId: string, code: string): void {
    try {
      this.deps.onMatched(userId, code);
    } catch (err) {
      console.error(`matchmaking: couldn't tell ${userId} about match ${code}`, err);
    }
  }

  /** Puts someone back after a failed pairing, in their old place, unless they cancelled meanwhile. */
  private requeue(w: Waiting): void {
    if (this.cancelled.has(w.searcher.userId)) return;
    this.waiting.set(w.searcher.userId, w);
  }
}
