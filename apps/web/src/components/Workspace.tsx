import Editor from "@monaco-editor/react";
import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { api, watchSubmission } from "../api";
import { ResultPanel, type Progress } from "./ResultPanel";
import type { Language, Problem, Submission } from "../types";

const loadDraft = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const saveDraft = (key: string, code: string) => {
  try {
    localStorage.setItem(key, code);
  } catch {
    /* ignore */
  }
};

const draftKey = (slug: string, lang: string, matchCode?: string) =>
  `codeduel:draft:${matchCode ? `match:${matchCode}:` : ""}${slug}:${lang}`;
// The last language picked, so a reload (e.g. mid-duel) doesn't switch back to Python.
const LANG_KEY = "codeduel:language";

type Props = {
  problem: Problem;
  languages: Language[];
  /** Set during a duel: submissions count toward the match. */
  match?: { code: string; token: string };
};

export function Workspace({ problem, languages, match}: Props) {
  const matchCode = match?.code;
  const matchToken = match?.token;
  const [langId, setLangId] = useState(() => {
    const saved = loadDraft(LANG_KEY);
    return saved && languages.some((l) => l.id === saved) ? saved : "python";
  });
  const [code, setCode] = useState("");
  const [result, setResult] = useState<Submission | null>(null);
  const [pending, setPending] = useState<Progress | null>(null);
  // Judge/submission errors only. Load errors live in the page.
  const [error, setError] = useState<string | null>(null);
  // Stops following the in-flight submission on unmount
  const watching = useRef<AbortController | null>(null);

  const language = languages.find((l) => l.id === langId);

  // Load the saved draft (or the starter template) when the problem or language changes
  useEffect(() => {
    if (!language) return;
    setCode(loadDraft(draftKey(problem.slug, language.id, matchCode)) ?? language.starter);
  }, [problem.slug, language, matchCode]);

  const onChange = (value: string | undefined) => {
    const next = value ?? "";
    setCode(next);
    saveDraft(draftKey(problem.slug, langId, matchCode), next);
  };

  const send = useCallback(
    async (mode: "run" | "submit") => {
      if (pending) return;
      const controller = new AbortController();
      watching.current = controller;
      setPending({ mode, status: "sending" });
      setError(null);
      try {
        const queued = await api.submit({ problemSlug: problem.slug, language: langId, source: code, mode, matchCode }, matchToken);
        const final = await watchSubmission(
          queued.id,
          (s) => {
            if (s.status === "queued" || s.status === "running") setPending({ mode, status: s.status });
          },
          controller.signal,
        );
        if (final.status === "failed") setError(final.error ?? "The judge failed. Please try again.");
        else setResult(final);
      } catch (e) {
        if ((e as Error).name !== "AbortError") setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) setPending(null);
      }
    },
    [pending, problem.slug, langId, code, matchCode, matchToken],
  );

  // Ctrl/Cmd+Enter = Run, Ctrl/Cmd+Shift+Enter = Submit
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        sendRef.current(e.shiftKey ? "submit" : "run");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => () => watching.current?.abort(), []);

  return (
    <main className="workspace">
      <section className="statement">
        <div className="statement-head">
          <h1>{problem.title}</h1>
          <span className={`badge ${problem.difficulty}`}>{problem.difficulty}</span>
        </div>
        <p className="limits">
          Time limit {problem.timeLimitMs / 1000}s · Memory {Math.round(problem.memoryLimitKb / 1000)} MB
        </p>
        <div className="markdown">
          <ReactMarkdown>{problem.statementMd}</ReactMarkdown>
        </div>
        {problem.samples.map((s, i) => (
          <div className="sample" key={i}>
            <h3>Example {i + 1}</h3>
            <div className="io-grid">
              <div>
                <label>Input</label>
                <pre>{s.input}</pre>
              </div>
              <div>
                <label>Output</label>
                <pre>{s.output}</pre>
              </div>
            </div>
          </div>
        ))}
      </section>

      <section className="editor-pane">
        <div className="toolbar">
          <select
            value={langId}
            onChange={(e) => {
              setLangId(e.target.value);
              saveDraft(LANG_KEY, e.target.value);
            }}
            aria-label="Language"
          >
            {languages.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
          <button
            className="ghost"
            onClick={() => language && onChange(language.starter)}
            title="Reset to starter code"
          >
            Reset
          </button>
          <div className="spacer" />
          <button className="secondary" disabled={!!pending} onClick={() => send("run")} title="Ctrl/⌘ + Enter">
            {pending?.mode === "run" ? "Running…" : "Run samples"}
          </button>
          <button className="primary" disabled={!!pending} onClick={() => send("submit")} title="Ctrl/⌘ + Shift + Enter">
            {pending?.mode === "submit" ? "Judging…" : "Submit"}
          </button>
        </div>

        <div className="editor-wrap">
          <Editor
            theme="vs-dark"
            language={language?.monaco ?? "python"}
            value={code}
            onChange={onChange}
            options={{
              fontFamily: "'JetBrains Mono', monospace",
              fontSize: 14,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              tabSize: 4,
              automaticLayout: true,
            }}
          />
        </div>

        <ResultPanel result={result} error={error} pending={pending} />
      </section>
    </main>
  );
}
