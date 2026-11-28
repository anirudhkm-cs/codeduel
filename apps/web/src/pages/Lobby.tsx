import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { guestName, setGuestName, validName } from "../guest";
import { useMe } from "../useMe";

/** Pick a name, then create a match or join one with its code. */
export function Lobby() {
  const navigate = useNavigate();
  const [name, setName] = useState(guestName() ?? "");
  const [code, setCode] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { user } = useMe();

  const trimmed = user ? user.login : validName(name);

  async function onCreate() {
    if (!trimmed) return;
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
    if (!trimmed || !code) return;
    if (!user) setGuestName(trimmed);
    navigate(`/duel/${code}`); // whether the match exists is checked by the room's join
  }

  return (
    <form className="list-page lobby" onSubmit={onJoin}>
      <h1>Duel</h1>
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
        disabled={!trimmed || creating}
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

      <button type="submit" className="secondary" disabled={!trimmed || !code}>
        Join
      </button>

      {error && <p className="error-box" role="alert">{error}</p>}
    </form>
  );
}
