export interface QueueEntry {
  userId: string;
  rating: number;
  joinedAt: number; // ms
}

export const BASE_WINDOW = 50;        // rating gap accepted immediately
export const WINDOW_GROWTH = 10;      // extra points per second waited
export const MAX_WINDOW = 400;

/** How far from their own rating this player will accept an opponent, after waiting `waitedMs`. */
export function searchWindow(waitedMs: number): number {
  const seconds = Math.max(0, waitedMs) / 1000;
  return Math.min(MAX_WINDOW, BASE_WINDOW + WINDOW_GROWTH * seconds);
}

/**
 * Pairs whoever can be paired right now. Longest-waiting first: each takes the closest-rated
 * player whose gap fits BOTH players' windows. Returns the pairs; unpaired entries stay queued.
 */
export function findPairs(queue: QueueEntry[], now: number): [QueueEntry, QueueEntry][] {
    const byWait = [...queue].sort((a, b) => a.joinedAt - b.joinedAt);
    const paired = new Set<string>();
    const pairs: [QueueEntry, QueueEntry] [] = [];

    for(const a of byWait){
        if(paired.has(a.userId)) continue;
        const windowA = searchWindow(now - a.joinedAt);

        let best: QueueEntry | null = null;
        let bestGap = Infinity;

        for(const b of byWait){
            if(b.userId === a.userId || paired.has(b.userId)) continue;
            const gap = Math.abs(a.rating - b.rating);
            const allowed = Math.min(windowA, searchWindow(now - b.joinedAt));
            if(gap <= allowed && gap < bestGap){
                best = b;
                bestGap = gap;
            }
        }

        if(best){
            pairs.push([a, best]);
            paired.add(a.userId);
            paired.add(best.userId);
        }
    }
    return pairs;
}