"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  EXPLORER_DEFAULT_WIDTH,
  EXPLORER_MIN_WIDTH,
  EXPLORER_WIDTH_KEY,
  clampExplorerWidth,
  explorerMaxWidth,
  explorerMaxWidthSnapshot,
  mobileViewportSnapshot,
  serverExplorerMaxWidthSnapshot,
  serverViewportSnapshot,
  subscribeToMobileViewport,
  subscribeToViewportResize,
} from "@/components/workspace/workspaceHelpers";

export function useExplorerResize() {
  // The explorer state belongs to the reader: only the collapse/expand buttons
  // change it. Selecting a tab or another task must not resize the workspace
  // under them.
  const [desktopExplorerCollapsed, setDesktopExplorerCollapsed] = useState(false);
  const [mobileExplorerOpen, setMobileExplorerOpen] = useState(false);
  const isMobile = useSyncExternalStore(
    subscribeToMobileViewport,
    mobileViewportSnapshot,
    serverViewportSnapshot,
  );
  const explorerMax = useSyncExternalStore(
    subscribeToViewportResize,
    explorerMaxWidthSnapshot,
    serverExplorerMaxWidthSnapshot,
  );
  const explorerCollapsed = isMobile ? !mobileExplorerOpen : desktopExplorerCollapsed;
  const [explorerWidth, setExplorerWidth] = useState(EXPLORER_DEFAULT_WIDTH);
  const [resizingExplorer, setResizingExplorer] = useState(false);
  const explorerDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const explorerWidthRef = useRef(EXPLORER_DEFAULT_WIDTH);

  useEffect(() => {
    explorerWidthRef.current = explorerWidth;
  }, [explorerWidth]);

  useEffect(() => {
    // Restore the persisted width after hydration: the server has no
    // localStorage, so the default width is what it renders first.
    const stored = Number.parseInt(window.localStorage.getItem(EXPLORER_WIDTH_KEY) ?? "", 10);
    if (Number.isFinite(stored) && stored > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExplorerWidth(clampExplorerWidth(stored));
    }
    function onViewportResize() {
      setExplorerWidth((width) => clampExplorerWidth(width));
    }
    window.addEventListener("resize", onViewportResize);
    return () => window.removeEventListener("resize", onViewportResize);
  }, []);

  useEffect(() => {
    if (!resizingExplorer) return;
    const previousUserSelect = document.body.style.userSelect;
    const previousCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    function onPointerMove(event: PointerEvent) {
      const drag = explorerDrag.current;
      if (!drag) return;
      const next = clampExplorerWidth(drag.startWidth + event.clientX - drag.startX);
      explorerWidthRef.current = next;
      setExplorerWidth(next);
    }
    function stopResize() {
      explorerDrag.current = null;
      setResizingExplorer(false);
      window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(explorerWidthRef.current));
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopResize);
    window.addEventListener("pointercancel", stopResize);
    return () => {
      document.body.style.userSelect = previousUserSelect;
      document.body.style.cursor = previousCursor;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopResize);
      window.removeEventListener("pointercancel", stopResize);
    };
  }, [resizingExplorer]);

  function startExplorerResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (isMobile) return;
    event.preventDefault();
    explorerDrag.current = { startX: event.clientX, startWidth: explorerWidth };
    setResizingExplorer(true);
  }

  function resetExplorerWidth() {
    setExplorerWidth(EXPLORER_DEFAULT_WIDTH);
    explorerWidthRef.current = EXPLORER_DEFAULT_WIDTH;
    window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(EXPLORER_DEFAULT_WIDTH));
  }

  function resizeExplorerWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    const max = explorerMaxWidth();
    let next = explorerWidth;
    if (event.key === "ArrowLeft") next -= 16;
    else if (event.key === "ArrowRight") next += 16;
    else if (event.key === "Home") next = EXPLORER_MIN_WIDTH;
    else if (event.key === "End") next = max;
    else return;
    event.preventDefault();
    const clamped = clampExplorerWidth(next);
    setExplorerWidth(clamped);
    explorerWidthRef.current = clamped;
    window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(clamped));
  }

  function collapseExplorer() {
    if (isMobile) setMobileExplorerOpen(false);
    else setDesktopExplorerCollapsed(true);
  }

  function expandExplorer() {
    if (isMobile) setMobileExplorerOpen(true);
    else setDesktopExplorerCollapsed(false);
  }

  return {
    isMobile,
    explorerMax,
    explorerCollapsed,
    explorerWidth,
    resizingExplorer,
    setMobileExplorerOpen,
    startExplorerResize,
    resetExplorerWidth,
    resizeExplorerWithKeyboard,
    collapseExplorer,
    expandExplorer,
  };
}
