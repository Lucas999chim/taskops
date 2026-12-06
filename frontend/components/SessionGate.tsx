"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import { isSessionEnding, type SessionUser } from "@/lib/session";

type SessionValue = {
  me: SessionUser | null;
  ready: boolean;
};

const SessionContext = createContext<SessionValue>({ me: null, ready: false });

export function useSession() {
  return useContext(SessionContext);
}

export function SessionGate({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<SessionUser | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (isSessionEnding()) {
        setReady(true);
        return;
      }
      void apiFetch("/auth/me")
        .then(async (response) => {
          if (!response.ok) {
            setMe(null);
            return;
          }
          const body = (await response.json()) as SessionUser;
          setMe(body);
        })
        .catch(() => {
          setMe(null);
        })
        .finally(() => setReady(true));
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  return <SessionContext.Provider value={{ me, ready }}>{children}</SessionContext.Provider>;
}
