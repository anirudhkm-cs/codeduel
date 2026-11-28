import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { Account } from "./components/Account";
import { Leaderboard } from "./pages/Leaderboard";
import { Lobby } from "./pages/Lobby";
import { MatchRoom } from "./pages/MatchRoom";
import { ProblemList } from "./pages/ProblemList";
import { ProblemPage } from "./pages/ProblemPage";
import { Profile } from "./pages/Profile";
import { MeProvider } from "./useMe";
import "./styles.css";

function App() {
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="logo">
          <span className="logo-bracket">&lt;</span>code<span className="logo-accent">duel</span>
          <span className="logo-bracket">/&gt;</span>
        </Link>
        <nav>
          <Link to="/">Problems</Link>
          <Link to="/duel">Duel</Link>
          <Link to="/leaderboard">Leaderboard</Link>
          <Account />
        </nav>
      </header>
      <Routes>
        <Route path="/" element={<ProblemList />} />
        <Route path="/problems/:slug" element={<ProblemPage />} />
        <Route path="/duel" element={<Lobby />} />
        <Route path="/duel/:code" element={<MatchRoom />} />
        <Route path="/u/:login" element={<Profile />} />
        <Route path="/leaderboard" element={<Leaderboard />} />
      </Routes>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <MeProvider>
        <App />
      </MeProvider>
    </BrowserRouter>
  </React.StrictMode>,
);
