import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import type { LeaderboardEntry } from "../types";

export function Leaderboard() {
  const [rows, setRows] = useState<LeaderboardEntry[] | null>(null); // null = still loading
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false; // StrictMode runs effects twice in dev; ignore the stale run
    api
      .leaderboard()
      .then((r) => !cancelled && setRows(r))
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <main className="profile-page"><p className="error-box">{error}</p></main>;
  if (!rows) return <main className="profile-page"><p className="muted">Loading…</p></main>;

  return (
    <main className="profile-page">
      <h1>Leaderboard</h1>
      {rows.length === 0 ? (
        <p className="muted">No rated matches yet. Sign in and win a duel to get on the board.</p>
      ) : (
        <table className="history">
          <thead>
            <tr>
              <th>#</th>
              <th>Player</th>
              <th>Matches</th>
              <th>Rating</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.login}>
                <td>{r.rank}</td>
                <td>
                  <Link to={`/u/${encodeURIComponent(r.login)}`} className="lb-player">
                    {r.avatarUrl && <img className="avatar" src={r.avatarUrl} alt="" width={24} height={24} />}
                    {r.name ?? r.login}
                  </Link>
                </td>
                <td>{r.ratedMatches}</td>
                <td className="delta">{r.rating}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
