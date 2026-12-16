"use client";

import { useEffect, useState } from "react";

/**
 * True only after `active` has stayed true for `delayMs`.
 *
 * Refresh-style loading states use this so fast local requests finish without
 * ever painting a skeleton or progress bar, while slow requests still give
 * the reader a quiet, delayed cue.
 */
export function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setReady(true), delayMs);
    return () => {
      window.clearTimeout(timer);
      setReady(false);
    };
  }, [active, delayMs]);

  return active && ready;
}
