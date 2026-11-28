import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { Workspace } from "../components/Workspace";
import { guestName, guestToken, setGuestName, validName } from "../guest";
import type { Language, MatchState, MatchView, PlayerState, Problem } from "../types";
import { useMatch, useServerNow } from "../useMatch";
import { useMe } from "../useMe";

// The server announces "active" before its database write finishes, so the first
// GET /api/matches/:code can still say "countdown" (no problem yet). Retry briefly.
const PROBLEM_RETRIES = 5;
const PROBLEM_RETRY_MS = 300;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The only component that ticks. Room and the editor don't re-render 4×/sec.
function Countdown({ target, clockOffset, secondsOnly = false }: {
  target: number;
  clockOffset: number;
  /** "5" instead of "0:05", for the start countdown. */
  secondsOnly?: boolean;
}) {
  const now = useServerNow(clockOffset);
  const secs = Math.max(0, Math.ceil((target - now) / 1000));
  if (secondsOnly) return <span className="countdown">{secs}</span>;
  const m = Math.floor(secs / 60);
  const s = String(secs % 60).padStart(2, "0");
  return <span className={`countdown${secs <= 60 ? " urgent" : ""}`}>{m}:{s}</span>;
}

// Gate: never connect without a name. useMatch can't be called conditionally,
// so the socket lives in <Room>, which only mounts once a name exists.
export function MatchRoom() {
  const { code = "" } = useParams();
  const { user, loading } = useMe();
  const [name, setName] = useState(guestName);

  // Wait for /api/me, or a signed-in user with no guest name sees the prompt flash.
  if (loading) return <p className="list-page">Loading…</p>;
  if (!user && !name) return <NamePrompt code={code} onDone={setName} />;
  return <Room code={code} />;
}

function NamePrompt({ code, onDone }: { code: string; onDone: (name: string) => void }) {
  const [value, setValue] = useState("");
  const trimmed = validName(value);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!trimmed) return;
    setGuestName(trimmed); // persist first, so useMatch's guestName() sees it
    onDone(trimmed); // re-renders MatchRoom → mounts Room → connects
  }

  return (
    <form className="list-page lobby" onSubmit={onSubmit}>
      <h1>Join duel {code.toUpperCase()}</h1>
      <label>
        Your name
        <input type="text" value={value} onChange={(e) => setValue(e.target.value)} maxLength={24} autoFocus />
      </label>
      <button type="submit" className="primary" disabled={!trimmed}>
        Join
      </button>
    </form>
  );
}

function Room({ code }: { code: string }) {
  const { view, you, error, clockOffset, connected, ready, forfeit } = useMatch(code);

  // Only once we've joined: before that, a failed connection shows up as `error`.
  const banner = view && !connected && (
    <p className="banner" role="status">Connection lost. Reconnecting…</p>
  );

  if (view?.state.phase === "active") {
    return (
      <>
        {banner}
        <Active code={view.code} state={view.state} you={you} error={error}
                clockOffset={clockOffset} onForfeit={forfeit} />
      </>
    );
  }
  return (
    <>
      {banner}
      <main className="list-page">
        <h1>Duel {view?.code ?? code.toUpperCase()}</h1>
        {error && <p className="error-box">{error}</p>}

        {!view ? (
          !error && <p>Joining…</p>
        ) : (
          <Phase view={view} you={you} clockOffset={clockOffset} onReady={ready} />
        )}
      </main>
    </>
  );
}

// A function rather than inline JSX so the switch can return. No default:
// if MatchPhase gains a fifth value, TypeScript flags the missing case.
function Phase({ view, you, clockOffset, onReady }: {
  view: MatchView;
  you: string | null;
  clockOffset: number;
  onReady: () => void;
}) {
  const { state } = view;
  switch (state.phase) {
    case "waiting":
      return <Waiting state={state} you={you} code={view.code} clockOffset={clockOffset} onReady={onReady} />;
    case "countdown":
      return (
        <section>
          <p className="countdown-big">
            {state.startsAt !== null && (
              <Countdown target={state.startsAt} clockOffset={clockOffset} secondsOnly />
            )}
          </p>
          <p className="muted">Get ready: the problem appears when this reaches zero.</p>
          {state.players.map((p) => (
            <DisconnectNotice key={p.id} player={p} you={you} clockOffset={clockOffset} />
          ))}
        </section>
      );
    case "active":
      return null;
    case "finished":
      return <Finished state={state} you={you} />;
  }
}

/** "Bob disconnected · forfeits in 0:24", for anyone inside their reconnect grace period. */
function DisconnectNotice({ player, you, clockOffset }: {
  player: PlayerState;
  you: string | null;
  clockOffset: number;
}) {
  if (player.connected || player.forfeitsAt === null) return null;
  return (
    <p className="notice">
      {player.id === you ? "You are" : `${player.name} is`} disconnected · forfeits in{" "}
      <Countdown target={player.forfeitsAt} clockOffset={clockOffset} />
    </p>
  );
}

function Waiting({ state, you, code, clockOffset, onReady }: {
  state: MatchState;
  you: string | null;
  code: string;
  clockOffset: number;
  onReady: () => void;
}) {
  const me = state.players.find((p) => p.id === you);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  // Clear a pending "Copied!" reset if we unmount (e.g. countdown starts).
  useEffect(() => () => clearTimeout(timerRef.current), []);

  // Queue match: the server starts it once both players connect, so there's no Ready and no code.
  if (state.arriveBy !== null) {
    return (
      <section>
        <p>
          Rated match: starting when both players are here{" "}
          <Countdown target={state.arriveBy} clockOffset={clockOffset} />
        </p>
        <ul>
          {state.players.map((p) => (
            <li key={p.id}>
              {p.name}
              {p.id === you && " (you)"}
              {" · "}
              {p.connected ? "here" : "on the way"}
            </li>
          ))}
        </ul>
      </section>
    );
  }

  function copyLink() {
    navigator.clipboard
      .writeText(window.location.href)
      .then(() => {
        setCopied(true);
        clearTimeout(timerRef.current); // double-click restarts the 1.5s
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        // Insecure context or permission denied: the code is still on screen.
      });
  }

  return (
    <section>
      <p>
        Share this code with your opponent: <strong>{code}</strong>{" "}
        <button type="button" className="secondary" onClick={copyLink}>
          {copied ? "Copied!" : "Copy link"}
        </button>
      </p>
      <ul>
        {[0, 1].map((i) => {
          const p = state.players[i];
          if (!p) return <li key={i} className="muted">Waiting for opponent…</li>;
          return (
            <li key={i}>
              {p.name}
              {p.id === you && " (you)"}
              {" · "}
              {p.ready ? "ready" : "not ready"}
            </li>
          );
        })}
      </ul>
      <button type="button" className="primary" onClick={onReady} disabled={!me || me.ready}>
        {me?.ready ? "Waiting for opponent…" : "Ready"}
      </button>
    </section>
  );
}

function Finished({ state, you }: { state: MatchState; you: string | null }) {
  const won = state.winnerId !== null && state.winnerId === you;

  let headline: string;
  let subtitle: string;
  if (state.endReason === "no_show") {
    // Called off before it started: whoever never connected is the one who didn't arrive.
    const iArrived = state.players.find((p) => p.id === you)?.connected ?? false;
    headline = "Match called off";
    subtitle = iArrived
      ? "Your opponent didn't show up. No rating change."
      : "You didn't open the room in time. No rating change.";
  } else if (state.endReason === "timeout") {
    headline = "Time's up";
    subtitle = "Nobody solved it in time";
  } else {
    headline = won ? "You won!" : "You lost";
    // A forfeit is either the button or running out of reconnect time.
    if (state.endReason === "forfeit") {
      subtitle = won ? "Your opponent forfeited or didn't come back" : "You forfeited or didn't reconnect in time";
    } else {
      subtitle = won ? "You solved it first" : "Your opponent solved it first";
    }
  }

  return (
    <section>
      <h2>{headline}</h2>
      <p>{subtitle}</p>
      <ul>
        {state.players.map((p) => (
          <li key={p.id}>
            {p.name}
            {p.id === you && " (you)"}: {p.total ? `${p.passed}/${p.total} tests` : "no submissions"}
          </li>
        ))}
      </ul>
      <Link to="/duel">{state.endReason === "no_show" ? "Find another match" : "Back to lobby"}</Link>
    </section>
  );
}

function Active({ code, state, you, error, clockOffset, onForfeit }: {
  code: string;
  state: MatchState;
  you: string | null;
  error: string | null;
  clockOffset: number;
  onForfeit: () => void;
}) {
  const [problem, setProblem] = useState<Problem | null>(null);
  const [languages, setLanguages] = useState<Language[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Keyed on code only: state changes on every broadcast, and we don't want to refetch then.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        let info = await api.match(code);
        for (let i = 0; !info.problem && i < PROBLEM_RETRIES && !cancelled; i++) {
          await sleep(PROBLEM_RETRY_MS);
          info = await api.match(code);
        }
        if (cancelled) return;
        if (!info.problem) throw new Error("The problem isn't available yet");
        const [p, langs] = await Promise.all([api.problem(info.problem.slug), api.languages()]);
        if (!cancelled) {
          setProblem(p);
          setLanguages(langs);
        }
      } catch (e) {
        if (!cancelled) setLoadError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code]);

  const me = state.players.find((p) => p.id === you);
  const opponent = state.players.find((p) => p.id !== you);

  function forfeit() {
    if (confirm("Forfeit the match? Your opponent wins.")) onForfeit();
  }

  return (
    <div className="match-room">
      <div className="match-bar">
        <span className="match-clock">
          {state.endsAt !== null && <Countdown target={state.endsAt} clockOffset={clockOffset} />}
        </span>
        {me && <PlayerProgress label="You" player={me} />}
        {opponent && <PlayerProgress label={opponent.name} player={opponent} />}
        {opponent && <DisconnectNotice player={opponent} you={you} clockOffset={clockOffset} />}
        <div className="spacer" />
        <span className="muted hint">Progress counts on Submit, not Run</span>
        <button type="button" className="ghost" onClick={forfeit}>Forfeit</button>
      </div>

      {state.endsAt !== null && <TimeUpNotice endsAt={state.endsAt} clockOffset={clockOffset} />}
      {(error || loadError) && <p className="error-box">{error ?? loadError}</p>}

      {problem && languages ? (
        // Workspace only reads match.code and match.token (strings), so a new object each render is fine.
        <Workspace problem={problem} languages={languages} match={{ code, token: guestToken() }} />
      ) : (
        !loadError && <p className="list-page">Loading problem…</p>
      )}
    </div>
  );
}

/**
 * After time-up the server keeps the match active for a few seconds while submits
 * made in time are judged. Say so, rather than showing a frozen 0:00.
 */
function TimeUpNotice({ endsAt, clockOffset }: { endsAt: number; clockOffset: number }) {
  const now = useServerNow(clockOffset, 500);
  if (now < endsAt) return null;
  return <p className="banner" role="status">Time's up. Judging the last submissions…</p>;
}

function PlayerProgress({ label, player }: { label: string; player: PlayerState }) {
  return (
    <span className="player-progress">
      {label}
      <progress value={player.passed} max={player.total || 1} />
      {player.passed}/{player.total || "?"}
    </span>
  );
}
