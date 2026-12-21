"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { findMatches, type LogLine, type LogMatch } from "@/lib/logSearch";

export type LogSearchTarget =
  | { kind: "match"; match: LogMatch }
  | { kind: "error"; line: LogLine; ordinal: number };

export type LogSearchController = {
  query: string;
  setQuery: (value: string) => void;
  errorsOnly: boolean;
  toggleErrorsOnly: () => void;
  matches: LogMatch[];
  /** 0-based index of the active keyword match, or -1 when there is none. */
  activeIndex: number;
  errorCount: number;
  activeErrorLine: { nodeId: string; lineIndex: number } | null;
  navigate: (delta: 1 | -1) => void;
  nextError: () => void;
  reset: () => void;
};

/**
 * Search and error navigation over the current log lines. Matches are derived
 * from the lines on every update, so live polling grows the total without
 * resetting the active match or scrolling the reader away.
 */
export function useLogSearch({
  lines,
  onNavigate,
}: {
  lines: readonly LogLine[];
  onNavigate?: (target: LogSearchTarget) => void;
}): LogSearchController {
  const [query, setQueryValue] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [activeError, setActiveError] = useState<{
    nodeId: string;
    lineIndex: number;
  } | null>(null);

  const onNavigateRef = useRef(onNavigate);
  useEffect(() => {
    onNavigateRef.current = onNavigate;
  }, [onNavigate]);

  const needle = query.trim();
  const matches = useMemo(
    () => findMatches(lines, needle, { errorsOnly }),
    [lines, needle, errorsOnly],
  );
  const errorLines = useMemo(
    () => lines.filter((line) => line.isError),
    [lines],
  );
  const currentIndex =
    matches.length > 0 ? Math.min(activeIndex, matches.length - 1) : -1;
  const activeErrorLine =
    activeError !== null &&
    lines.some(
      (line) =>
        line.isError &&
        line.nodeId === activeError.nodeId &&
        line.lineIndex === activeError.lineIndex,
    )
      ? activeError
      : null;

  const emit = useCallback((target: LogSearchTarget) => {
    onNavigateRef.current?.(target);
  }, []);

  const setQuery = useCallback(
    (value: string) => {
      setQueryValue(value);
      setActiveIndex(0);
      const trimmed = value.trim();
      if (errorsOnly) {
        // Editing or clearing the keyword keeps the current error highlight.
        // Only a non-empty query with zero matching error lines clears it.
        if (trimmed === "") return;
        const nextMatches = findMatches(lines, trimmed, { errorsOnly: true });
        if (nextMatches.length > 0) {
          emit({ kind: "match", match: nextMatches[0] });
        } else {
          setActiveError(null);
        }
        return;
      }
      setActiveError(null);
      const nextMatches = findMatches(lines, trimmed, { errorsOnly: false });
      if (nextMatches.length > 0) {
        emit({ kind: "match", match: nextMatches[0] });
      }
    },
    [emit, errorsOnly, lines],
  );

  const navigate = useCallback(
    (delta: 1 | -1) => {
      if (matches.length === 0) return;
      const from = currentIndex < 0 ? (delta > 0 ? -1 : 0) : currentIndex;
      const next =
        (((from + delta) % matches.length) + matches.length) % matches.length;
      setActiveIndex(next);
      emit({ kind: "match", match: matches[next] });
    },
    [currentIndex, emit, matches],
  );

  const toggleErrorsOnly = useCallback(() => {
    const next = !errorsOnly;
    setErrorsOnly(next);
    setActiveIndex(0);
    setActiveError(null);
    if (next) {
      const errors = lines.filter((line) => line.isError);
      if (errors.length > 0) {
        const first = errors[0];
        setActiveError({ nodeId: first.nodeId, lineIndex: first.lineIndex });
        emit({ kind: "error", line: first, ordinal: 0 });
        return;
      }
    }
    const nextMatches = findMatches(lines, needle, { errorsOnly: next });
    if (nextMatches.length > 0) {
      emit({ kind: "match", match: nextMatches[0] });
    }
  }, [emit, errorsOnly, lines, needle]);

  const nextError = useCallback(() => {
    if (errorLines.length === 0) return;
    const current = activeError
      ? errorLines.findIndex(
          (line) =>
            line.nodeId === activeError.nodeId &&
            line.lineIndex === activeError.lineIndex,
        )
      : -1;
    const ordinal = (current + 1) % errorLines.length;
    const line = errorLines[ordinal];
    setActiveError({ nodeId: line.nodeId, lineIndex: line.lineIndex });
    emit({ kind: "error", line, ordinal });
  }, [activeError, emit, errorLines]);

  const reset = useCallback(() => {
    setQueryValue("");
    setErrorsOnly(false);
    setActiveIndex(0);
    setActiveError(null);
  }, []);

  return {
    query,
    setQuery,
    errorsOnly,
    toggleErrorsOnly,
    matches,
    activeIndex: currentIndex,
    errorCount: errorLines.length,
    activeErrorLine,
    navigate,
    nextError,
    reset,
  };
}
