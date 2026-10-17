"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";

export type LeaveProceed = () => void;

export type LeaveBlocker = (href: string, proceed: LeaveProceed) => boolean;

type LeaveGuardApi = {
  requestNavigate: (href: string, proceed?: LeaveProceed) => void;
  setBlocker: (blocker: LeaveBlocker | null) => void;
};

const LeaveGuardContext = createContext<LeaveGuardApi | null>(null);

export function LeaveGuard({ children }: { children: ReactNode }) {
  const router = useRouter();
  const blockerRef = useRef<LeaveBlocker | null>(null);

  const setBlocker = useCallback((blocker: LeaveBlocker | null) => {
    blockerRef.current = blocker;
  }, []);

  const requestNavigate = useCallback(
    (href: string, proceed?: LeaveProceed) => {
      const go = proceed ?? (() => router.push(href));
      if (blockerRef.current?.(href, go)) return;
      go();
    },
    [router],
  );

  useEffect(() => {
    function onClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const element = eventTargetElement(event.target);
      if (!element) return;
      const anchor = element.closest("a");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const href = internalHref(anchor);
      if (!href || !blockerRef.current) return;
      const proceed = () => router.push(href);
      if (!blockerRef.current(href, proceed)) return;
      event.preventDefault();
      event.stopPropagation();
    }

    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [router]);

  const api = useMemo(() => ({ requestNavigate, setBlocker }), [requestNavigate, setBlocker]);

  return <LeaveGuardContext.Provider value={api}>{children}</LeaveGuardContext.Provider>;
}

export function useLeaveGuard(): LeaveGuardApi {
  const api = useContext(LeaveGuardContext);
  if (!api) throw new Error("useLeaveGuard must be used within LeaveGuard");
  return api;
}

function eventTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function internalHref(anchor: HTMLAnchorElement): string | null {
  const raw = anchor.getAttribute("href");
  if (!raw || raw.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(anchor.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
