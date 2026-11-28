import type { SubmissionRepository } from "../submissions/repository.js";
import type { SubmissionUpdates } from "../submissions/updates.js";
import type { MatchManager } from "./manager.js";

export function listenForMatchResults(deps: {
  updates: SubmissionUpdates;
  submissions: SubmissionRepository;
  manager: Pick<MatchManager, "recordResult">;
}): () => void {
  return deps.updates.subscribe((id) => {
    void handle(id).catch((err) => console.error(`Match result for submission ${id} failed`, err));
  });

  async function handle(id: string): Promise<void> {
    const s = await deps.submissions.get(id);
    if (!s || !s.matchId || !s.playerId) return; 
    if (s.mode !== "submit") return; 
    if (s.status === "failed") return deps.manager.recordResult(s.matchId, s.playerId, null, s.id);
    if (s.status !== "done" || !s.result) return;
    deps.manager.recordResult(
      s.matchId,
      s.playerId,
      { passed: s.result.passed, total: s.result.total, accepted: s.result.verdict === "accepted" },
      s.id,
    );
  }
}