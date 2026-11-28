import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, ApiError } from "./api";
import { linkedUser, setLinkedUser, storedGuestToken } from "./guest";
import type { Me } from "./types";

type MeState = { user: Me | null; loading: boolean; refresh: () => Promise<void> };

const MeContext = createContext<MeState | null>(null);

export function MeProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      setUser(await api.me());
    } catch (e) {
      // 401 just means "guest". Anything else: log it, and still treat them as a guest.
      if (!(e instanceof ApiError && e.status === 401)) console.error("Couldn't load /api/me", e);
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Claim this browser's guest matches, once per (browser, user).
  const userId = user?.id;
  useEffect(() => {
    if (!userId || linkedUser() === userId) return;
    const token = storedGuestToken(); // never create a token just to link it
    if (!token) return;
    api
      .linkGuest(token)
      .then(() => setLinkedUser(userId))
      .catch((e) => {
        // 409: another account already owns this browser's guest. That's final, so stop asking.
        if (e instanceof ApiError && e.status === 409) setLinkedUser(userId);
        else console.warn("Couldn't link guest matches", e); // not stored, so the next load retries
      });
  }, [userId]);

  return <MeContext.Provider value={{ user, loading, refresh }}>{children}</MeContext.Provider>;
}

export function useMe(): MeState {
  const ctx = useContext(MeContext);
  if (!ctx) throw new Error("useMe must be used inside <MeProvider>");
  return ctx;
}
