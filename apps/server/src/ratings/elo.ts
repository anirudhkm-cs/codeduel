export const DEFAULT_RATING = 1200;
export const K = 32;

/** Probability that a player rated `ra` beats one rated `rb`. */
export function expected(ra: number, rb: number): number {
  return 1 / (1 + 10 ** ((rb - ra) / 400));
}

/**
 * New ratings after one match. `scoreA` is 1 if A won, 0 if B won, 0.5 for a draw.
 * Rounded to whole numbers.
 */
export function newRatings(
  ra: number,
  rb: number,
  scoreA: 0 | 0.5 | 1,
): { a: number; b: number } {
  const delta = Math.round(K * (scoreA - expected(ra, rb)));
  return { a: ra + delta, b: rb - delta };
}
