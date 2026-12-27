"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

export const TAB_CHANGE_EVENT = "taskops:tabchange";

/** Resolve a valid tab key from a location search string. */
export function tabFromSearch<T extends string>(
  search: string,
  keys: readonly T[],
  fallback: T,
  aliases?: Readonly<Record<string, T>>,
): T {
  const value = new URLSearchParams(search).get("tab");
  if (value !== null) {
    if ((keys as readonly string[]).includes(value)) {
      return value as T;
    }
    if (aliases && Object.prototype.hasOwnProperty.call(aliases, value)) {
      const target = aliases[value];
      if ((keys as readonly string[]).includes(target)) return target;
    }
  }
  return fallback;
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
  aliases?: Readonly<Record<string, T>>,
): readonly [T, (next: T) => void] {
  const tab = useSyncExternalStore(
    subscribeTab,
    () => tabFromSearch(window.location.search, keys, fallback, aliases),
    () => fallback,
  );

  // Normalize legacy aliased ?tab= keys in place without pushing history.
  useEffect(() => {
    if (!aliases || typeof window === "undefined") return;
    const raw = new URLSearchParams(window.location.search).get("tab");
    if (raw === null || (keys as readonly string[]).includes(raw)) return;
    if (!Object.prototype.hasOwnProperty.call(aliases, raw)) return;
    const target = aliases[raw];
    if (!(keys as readonly string[]).includes(target)) return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", target);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    window.dispatchEvent(new Event(TAB_CHANGE_EVENT));
  }, [keys, aliases]);

  const selectTab = useCallback(
    (next: T) => {
      const current = tabFromSearch(window.location.search, keys, fallback, aliases);
      if (current === next) return;
      const url = new URL(window.location.href);
      url.searchParams.set("tab", next);
      window.history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
      window.dispatchEvent(new Event(TAB_CHANGE_EVENT));
    },
    [keys, fallback, aliases],
  );

  return [tab, selectTab] as const;
}
