"use client";

import { useEffect, useState } from "react";

/** The slice of ``document`` the visibility helpers need. */
export type VisibilityDocument = Pick<
  Document,
  "visibilityState" | "addEventListener" | "removeEventListener"
>;

function currentDocument(): VisibilityDocument | null {
  return typeof document === "undefined" ? null : document;
}

/**
 * True unless the page is explicitly hidden.
 *
 * A missing document (SSR, Node tests, an embedded renderer) counts as
 * visible so callers keep their normal initial load and never throw.
 */
export function documentIsVisible(doc: VisibilityDocument | null = currentDocument()): boolean {
  if (!doc) return true;
  return doc.visibilityState !== "hidden";
}

/**
 * Subscribe to tab visibility changes. Returns an unsubscribe function.
 *
 * The listener receives the new visible state, so a poller can stop its timer
 * while hidden and refresh immediately when the tab comes back.
 */
export function subscribeDocumentVisibility(
  listener: (visible: boolean) => void,
  doc: VisibilityDocument | null = currentDocument(),
): () => void {
  if (!doc) return () => {};
  const onChange = () => listener(documentIsVisible(doc));
  doc.addEventListener("visibilitychange", onChange);
  return () => doc.removeEventListener("visibilitychange", onChange);
}

/**
 * Reactive ``document.visibilityState`` check for components that poll.
 *
 * Starts as visible when there is no document, and re-renders when the tab is
 * hidden or shown. Polling effects include this value in their dependencies so
 * a hidden tab stops scheduling and a visible tab refreshes immediately.
 */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(() =>
    documentIsVisible(currentDocument()),
  );

  useEffect(() => {
    const doc = currentDocument();
    if (!doc) return;
    const sync = () => setVisible(documentIsVisible(doc));
    sync();
    doc.addEventListener("visibilitychange", sync);
    return () => doc.removeEventListener("visibilitychange", sync);
  }, []);

  return visible;
}
