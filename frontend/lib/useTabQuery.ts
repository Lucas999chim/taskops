"use client";

import { useCallback, useSyncExternalStore } from "react";

const TAB_CHANGE_EVENT = "taskops:tabchange";

/** Resolve a valid tab key from a location search string. */
export function tabFromSearch<T extends string>(
  search: string,
  keys: readonly T[],
  fallback: T,
): T {
  const value = new URLSearchParams(search).get("tab");
  return value !== null && (keys as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function subscribeTab(callback: () => void): () => void {
  window.addEventListener("popstate", callback);
  window.addEventListener(TAB_CHANGE_EVENT, callback);
  return () => {
    window.removeEventListener("popstate", callback);
    window.removeEventListener(TAB_CHANGE_EVENT, callback);
  };
}

/**
 * Controlled tab state that stays in sync with `?tab=` without a Next.js
 * server round-trip. Tab changes use the native History API so visited panels
 * can stay mounted and browser back/forward restores the previous tab.
 */
export function useTabQuery<T extends string>(
  keys: readonly T[],
  fallback: T,
): readonly [T, (next: T) => void] {
  const tab = useSyncExternalStore(
    subscribeTab,
    () => tabFromSearch(window.location.search, keys, fallback),
    () => fallback,
  );

  const selectTab = useCallback(
    (next: T) => {
      const current = tabFromSearch(window.location.search, keys, fallback);
      if (current === next) return;
      const url = new URL(window.location.href);
      url.searchParams.set("tab", next);
      window.history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
      window.dispatchEvent(new Event(TAB_CHANGE_EVENT));
    },
    [keys, fallback],
  );

  return [tab, selectTab] as const;
}
