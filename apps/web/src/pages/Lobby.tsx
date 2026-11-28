import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api, signInUrl } from "../api";
import { guestName, setGuestName, validName } from "../guest";
import { useMe } from "../useMe";
import { useQueue } from "../useQueue";

/** Pick a name, then create a match or join one with its code; signed in, find a rated match. */
export function Lobby() {
  const navigate = useNavigate();
  const [name, setName] = useState(guestName() ?? "");
  const [code, setCode] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { user, refresh } = useMe();
  const queue = useQueue(user !== null); // guests can't queue, so they don't need its socket
  const inQueue = queue.state.kind === "joining" || queue.state.kind === "searching";
  const trimmed = user ? user.login : validName(name);

  // Coming back from a rated match: the rating range below should use the new rating.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function onCreate() {
    if (!trimmed || inQueue) return;
    setCreating(true);
    setError(null);
    try {
      const { code } = await api.createMatch();
      if (!user) setGuestName(trimmed); // saved before navigating: the room connects with it
      navigate(`/duel/${code}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setCreating(false);
    }
  }

  function onJoin(e: FormEvent) {
    e.preventDefault(); // stop the browser's full-page form submit
    if (!trimmed || !code || inQueue) return;
    if (!user) setGuestName(trimmed);
    navigate(`/duel/${code}`); // whether the match exists is checked by the room's join
  }

  return (
    <form className="list-page lobby" onSubmit={onJoin}>
      <h1>Duel</h1>

      <section className="queue">
        <h2>Rated match</h2>
        {!user ? (
          <p className="muted">
            <a href={signInUrl}>Sign in with GitHub</a> to play rated matches
          </p>
        ) : inQueue ? (
          <>
            <p>Searching… {queue.state.kind === "searching" ? formatWait(queue.state.waitedMs) : "0:00"}</p>
            {queue.state.kind === "searching" && queue.state.window > 0 && (
              <p className="muted">
                Opponents rated {user.rating - Math.floor(queue.state.window)}–
                {user.rating + Math.floor(queue.state.window)}
              </p>
            )}
            <button type="button" className="secondary" onClick={queue.cancel}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="primary" onClick={queue.find} disabled={creating}>
            Find a rated match
          </button>
        )}
        {queue.state.kind === "error" && (
          <p className="error-box" role="alert">{queue.state.message}</p>
        )}
      </section>

      {user ? (
        <p className="muted">
          Playing as <strong>{user.login}</strong>
        </p>
      ) : (
        <label>
          Name
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={24} />
        </label>
      )}

      <button
        type="button"
        className="primary"
        onClick={onCreate}
        disabled={!trimmed || creating || inQueue}
      >
        {creating ? "Creating…" : "Create match"}
      </button>

      <label>
        Match code
        <input
          type="text"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().slice(0, 6))}
          maxLength={6}
        />
      </label>

      <button type="submit" className="secondary" disabled={!trimmed || !code || inQueue}>
        Join
      </button>

      {error && <p className="error-box" role="alert">{error}</p>}
    </form>
  );
}

function formatWait(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
