"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { apiFetch } from "@/lib/api";
import { clearQueryCache, setQueryCacheOwner } from "@/lib/queryCache";
import { isSessionEnding, type SessionUser } from "@/lib/session";

type SessionValue = {
  me: SessionUser | null;
  ready: boolean;
  /** Re-read /auth/me after a change that other parts of the shell display. */
  refresh: () => Promise<void>;
};

const SessionContext = createContext<SessionValue>({
  me: null,
  ready: false,
  refresh: async () => {},
});

export function useSession() {
  return useContext(SessionContext);
}

export function SessionGate({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<SessionUser | null>(null);
  const [ready, setReady] = useState(false);

  const refresh = useCallback(async () => {
    if (isSessionEnding()) {
      clearQueryCache();
      return;
    }
    try {
      const response = await apiFetch("/auth/me");
      if (response.status === 401) {
        clearQueryCache();
        setMe(null);
        return;
      }
      if (!response.ok) return;
      const next = (await response.json()) as SessionUser;
      setQueryCacheOwner(next?.username ?? null);
      setMe(next);
    } catch {
      // Keep the last known session user on a transient refresh failure.
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (isSessionEnding()) {
        clearQueryCache();
        setReady(true);
        return;
      }
      void refresh().finally(() => setReady(true));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  const value = useMemo(() => ({ me, ready, refresh }), [me, ready, refresh]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
