"use client";

import { useMemo, type ReactNode } from "react";

import { theme } from "@/components/ui/kit";
import type { LogLevel } from "@/lib/logLines";
import {
  displayLines,
  groupMatchesByLine,
  highlightSegments,
  type LogMatch,
} from "@/lib/logSearch";

type LogPalette = {
  timestamp: string;
  message: string;
  chip: (level: LogLevel) => { color: string; background: string; border: string };
  errorBackground: string;
  errorActiveBackground: string;
  errorActiveBar: string;
  match: { background: string; color: string; activeBackground: string; activeColor: string };
};

const THEME_PALETTE: LogPalette = {
  timestamp: "var(--log-console-muted)",
  message: "var(--log-console-fg)",
  chip: (level) => {
    switch (level) {
      case "DEBUG":
        return {
          color: "var(--log-level-debug-fg)",
          background: "var(--log-level-debug-bg)",
          border: "var(--log-level-debug-border)",
        };
      case "INFO":
        return {
          color: "var(--log-level-info-fg)",
          background: "var(--log-level-info-bg)",
          border: "var(--log-level-info-border)",
        };
      case "WARN":
        return {
          color: "var(--log-level-warn-fg)",
          background: "var(--log-level-warn-bg)",
          border: "var(--log-level-warn-border)",
        };
      case "ERROR":
        return {
          color: "var(--log-level-error-fg)",
          background: "var(--log-level-error-bg)",
          border: "var(--log-level-error-border)",
        };
      default: {
        const unexpected: never = level;
        return unexpected;
      }
    }
  },
  errorBackground: "var(--log-console-error-bg)",
  errorActiveBackground: "var(--log-console-error-active-bg)",
  errorActiveBar: "var(--log-console-error-bar)",
  match: {
    background: "var(--log-console-match-bg)",
    color: "var(--log-console-match-fg)",
    activeBackground: "var(--log-console-match-active-bg)",
    activeColor: "var(--log-console-match-active-fg)",
  },
};

const TERMINAL_PALETTE: LogPalette = {
  timestamp: "#94a3b8",
  message: "#e5e7eb",
  chip: (level) => {
    switch (level) {
      case "DEBUG":
        return { color: "#cbd5e1", background: "rgba(148, 163, 184, 0.16)", border: "rgba(148, 163, 184, 0.4)" };
      case "INFO":
        return { color: "#7dd3fc", background: "rgba(56, 189, 248, 0.16)", border: "rgba(56, 189, 248, 0.4)" };
      case "WARN":
        return { color: "#fcd34d", background: "rgba(251, 191, 36, 0.16)", border: "rgba(251, 191, 36, 0.4)" };
      case "ERROR":
        return { color: "#fca5a5", background: "rgba(248, 113, 113, 0.18)", border: "rgba(248, 113, 113, 0.42)" };
      default: {
        const unexpected: never = level;
        return unexpected;
      }
    }
  },
  errorBackground: "rgba(248, 113, 113, 0.1)",
  errorActiveBackground: "rgba(248, 113, 113, 0.24)",
  errorActiveBar: "#f87171",
  match: {
    background: "rgba(250, 204, 21, 0.34)",
    color: "#f8fafc",
    activeBackground: "#f59e0b",
    activeColor: "#111827",
  },
};

export function AttemptLog({
  text,
  terminal = false,
  matches = [],
  activeMatchIndex = null,
  errorsOnly = false,
  activeErrorLine = null,
  lineKeyPrefix,
}: {
  text: string;
  terminal?: boolean;
  /** Keyword matches for this text, in raw-line offsets, with global ordinals. */
  matches?: readonly LogMatch[];
  activeMatchIndex?: number | null;
  /** Hide non-error lines and tint the remaining error rows. */
  errorsOnly?: boolean;
  /** Local line index highlighted as the current Next error target. */
  activeErrorLine?: number | null;
  /** Stable prefix for data-log-line keys so a parent can scroll to a line. */
  lineKeyPrefix?: string;
}) {
  const { token } = theme.useToken();
  const lines = useMemo(() => displayLines(text), [text]);
  const byLine = useMemo(() => groupMatchesByLine(matches), [matches]);
  const palette: LogPalette = terminal ? TERMINAL_PALETTE : THEME_PALETTE;
  const shown = errorsOnly ? lines.filter((line) => line.isError) : lines;
  return (
    <div
      className="attempt-log"
      data-variant={terminal ? "terminal" : "default"}
      style={{ minWidth: "max-content" }}
    >
      {errorsOnly && lines.length > 0 && shown.length === 0 ? (
        <p style={{ margin: 0, fontSize: 11, lineHeight: "20px", color: palette.timestamp }}>
          No error lines.
        </p>
      ) : null}
      {shown.map((row) => {
        const lineMatches = byLine.get(row.index) ?? [];
        const isActiveError = activeErrorLine === row.index;
        const errorBackground = isActiveError
          ? palette.errorActiveBackground
          : row.isError
            ? palette.errorBackground
            : undefined;
        const levelBase = row.timestamp === null ? null : 3 + row.timestamp.length;
        const messageBase =
          levelBase === null ? 0 : levelBase + row.level.length + 3;
        return (
          <div
            key={row.index}
            data-log-line={
              lineKeyPrefix !== undefined ? `${lineKeyPrefix}:${row.index}` : undefined
            }
            data-log-line-index={row.index}
            data-log-error={row.isError ? "true" : undefined}
            data-log-error-active={isActiveError ? "true" : undefined}
            style={{
              display: "grid",
              gridTemplateColumns: "188px 56px auto",
              columnGap: 8,
              alignItems: "start",
              padding: "1px 0",
              fontSize: 12,
              lineHeight: "20px",
              background: errorBackground,
              boxShadow: isActiveError ? `inset 3px 0 0 ${palette.errorActiveBar}` : undefined,
              borderRadius: isActiveError ? 3 : undefined,
            }}
          >
            <span
              style={{
                color: palette.timestamp,
                fontFamily: token.fontFamilyCode,
                whiteSpace: "pre",
              }}
            >
              {row.timestamp === null ? null : (
                <HighlightedText
                  text={row.timestamp}
                  baseOffset={1}
                  matches={lineMatches}
                  activeMatchIndex={activeMatchIndex}
                  matchPalette={palette.match}
                />
              )}
            </span>
            <LevelChip
              level={row.level}
              paint={palette.chip(row.level)}
              fontFamily={token.fontFamilyCode}
              content={
                levelBase === null ? undefined : (
                  <HighlightedText
                    text={row.level}
                    baseOffset={levelBase}
                    matches={lineMatches}
                    activeMatchIndex={activeMatchIndex}
                    matchPalette={palette.match}
                  />
                )
              }
            />
            <span
              style={{
                color: palette.message,
                fontFamily: token.fontFamilyCode,
                whiteSpace: "pre",
              }}
            >
              {row.message === "" ? (
                "\u00a0"
              ) : (
                <HighlightedText
                  text={row.message}
                  baseOffset={messageBase}
                  matches={lineMatches}
                  activeMatchIndex={activeMatchIndex}
                  matchPalette={palette.match}
                />
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function HighlightedText({
  text,
  baseOffset,
  matches,
  activeMatchIndex,
  matchPalette,
}: {
  text: string;
  baseOffset: number;
  matches: readonly LogMatch[];
  activeMatchIndex: number | null;
  matchPalette: { background: string; color: string; activeBackground: string; activeColor: string };
}) {
  if (matches.length === 0 || text === "") return <>{text}</>;
  const segments = highlightSegments(text, baseOffset, matches);
  return (
    <>
      {segments.map((segment, index) =>
        segment.matchIndex === null ? (
          <span key={index}>{segment.text}</span>
        ) : (
          <mark
            key={index}
            data-log-match={segment.matchIndex}
            data-log-match-active={segment.matchIndex === activeMatchIndex ? "true" : undefined}
            className={
              segment.matchIndex === activeMatchIndex
                ? "log-match log-match--active"
                : "log-match"
            }
            style={{
              color:
                segment.matchIndex === activeMatchIndex
                  ? matchPalette.activeColor
                  : matchPalette.color,
              background:
                segment.matchIndex === activeMatchIndex
                  ? matchPalette.activeBackground
                  : matchPalette.background,
              borderRadius: 2,
              padding: "0 1px",
              boxShadow:
                segment.matchIndex === activeMatchIndex
                  ? `0 0 0 1px ${matchPalette.activeBackground}`
                  : undefined,
            }}
          >
            {segment.text}
          </mark>
        ),
      )}
    </>
  );
}

function LevelChip({
  level,
  paint,
  fontFamily,
  content,
}: {
  level: LogLevel;
  paint: { color: string; background: string; border: string };
  fontFamily: string;
  content?: ReactNode;
}) {
  return (
    <span
      style={{
        display: "inline-block",
        boxSizing: "border-box",
        width: 56,
        textAlign: "center",
        fontFamily,
        fontSize: 11,
        fontWeight: 600,
        lineHeight: "18px",
        borderRadius: 4,
        border: `1px solid ${paint.border}`,
        background: paint.background,
        color: paint.color,
      }}
    >
      {content ?? level}
    </span>
  );
}
