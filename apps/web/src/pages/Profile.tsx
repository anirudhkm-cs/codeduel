import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import type { MatchHistoryEntry, UserProfile } from "../types";

// Same gate idea as MatchRoom: the key remounts the view when the login changes
// (e.g. clicking an opponent's link), so no state carries over from the last profile.
export function Profile() {
  const { login = "" } = useParams();
  return <ProfileView key={login} login={login} />;
}

function ProfileView({ login }: { login: string }) {
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [matches, setMatches] = useState<MatchHistoryEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false; // StrictMode runs effects twice in dev; ignore the stale run
    Promise.all([api.user(login), api.userMatches(login)])
      .then(([p, page]) => {
        if (cancelled) return;
        setProfile(p);
        setMatches(page.matches);
        setCursor(page.nextCursor);
      })
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [login]);

  const loadMore = () => {
    if (!cursor) return;
    setLoadingMore(true);
    api
      .userMatches(login, cursor)
      .then((page) => {
        setMatches((prev) => [...prev, ...page.matches]); // functional update: append, don't replace
        setCursor(page.nextCursor);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoadingMore(false));
  };

  if (error) return <main className="profile-page"><p className="error-box">{error}</p></main>;
  if (!profile) return <main className="profile-page"><p className="muted">Loading…</p></main>;

  return (
    <main className="profile-page">
      <header className="profile-header">
        {profile.avatarUrl && <img className="avatar" src={profile.avatarUrl} alt="" width={72} height={72} />}
        <div>
          <h1>{profile.name ?? profile.login}</h1>
          <p className="muted">@{profile.login}</p>
        </div>
        <div className="profile-stats">
          <div><strong>{profile.rating}</strong> rating</div>
          <div><strong>{profile.ratedMatches}</strong> rated {profile.ratedMatches === 1 ? "match" : "matches"}</div>
        </div>
      </header>

      <h2>Matches</h2>
      {matches.length === 0 ? (
        <p className="muted">No matches yet.</p>
      ) : (
        <table className="history">
          <thead>
            <tr><th>Opponent</th><th>Problem</th><th>Result</th><th>Reason</th><th>Rating</th></tr>
          </thead>
          <tbody>
            {matches.map((m) => (
              <tr key={m.matchId}>
                <td>
                  {m.opponentLogin ? <Link to={`/u/${m.opponentLogin}`}>{m.opponentName}</Link> : m.opponentName}
                </td>
                <td><Link to={`/problems/${m.problemSlug}`}>{m.problemTitle}</Link></td>
                <td className={`result ${m.result}`}>{m.result}</td>
                <td>{m.reason}</td>
                <td className="delta">{formatDelta(m.ratingChange)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {cursor && (
        <button onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
    </main>
  );
}

/** +12, −8 (a real minus sign, U+2212), 0, or a dash when unrated. */
function formatDelta(d: number | null): string {
  if (d === null) return "—";
  if (d > 0) return `+${d}`;
  if (d < 0) return `\u2212${-d}`;
  return "0";
}
