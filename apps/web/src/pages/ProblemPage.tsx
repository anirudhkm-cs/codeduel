import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../api";
import { Workspace } from "../components/Workspace";
import type { Language, Problem } from "../types";

export function ProblemPage() {
  const { slug = "" } = useParams();
  const [problem, setProblem] = useState<Problem | null>(null);
  const [languages, setLanguages] = useState<Language[]>([]);
  // Load errors only. Judge errors live in Workspace.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setProblem(null);
    setError(null);
    Promise.all([api.problem(slug), api.languages()])
      .then(([p, langs]) => {
        setProblem(p);
        setLanguages(langs);
      })
      .catch((e: Error) => setError(e.message));
  }, [slug]);

  if (error) return <main className="list-page"><p className="error-box">{error}</p></main>;
  if (!problem) return <main className="list-page"><p className="muted">Loading…</p></main>;

  return <Workspace key={problem.slug} problem={problem} languages={languages} />;
}
