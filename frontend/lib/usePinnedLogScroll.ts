"use client";

import { useCallback, useEffect, useRef, type RefObject, type UIEvent } from "react";

const PIN_THRESHOLD_PX = 48;

/**
 * Follow new log text only while the reader is already at the bottom.
 * Opening another attempt (pinKey) starts pinned again.
 */
export function usePinnedLogScroll(
  ref: RefObject<HTMLDivElement | null>,
  text: string,
  pinKey: number | null,
) {
  const pinned = useRef(true);
  const seenKey = useRef(pinKey);

  useEffect(() => {
    if (seenKey.current === pinKey) return;
    seenKey.current = pinKey;
    pinned.current = true;
  }, [pinKey]);

  useEffect(() => {
    const node = ref.current;
    if (!node || !pinned.current) return;
    node.scrollTop = node.scrollHeight;
  }, [ref, text, pinKey]);

  return useCallback((event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    pinned.current = distance <= PIN_THRESHOLD_PX;
  }, []);
}
