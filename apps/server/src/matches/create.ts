import type { ProblemRepository } from "../problems/repository.js";
import type { MatchRecord, MatchRepository } from "./repository.js";

export async function createMatch(deps: {
  problems: ProblemRepository;
  matches: MatchRepository;
}): Promise<MatchRecord | null> {
  const problem = await deps.problems.random();
  if (!problem) return null;
  return deps.matches.create(problem.id);
}