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
  match: { background: string; activeBackground: string };
};

const TERMINAL_PALETTE: LogPalette = {
  timestamp: "#64748b",
  message: "#e5e7eb",
  chip: (level) => {
    switch (level) {
      case "DEBUG":
        return { color: "#94a3b8", background: "rgba(148, 163, 184, 0.12)", border: "rgba(148, 163, 184, 0.35)" };
      case "INFO":
        return { color: "#7dd3fc", background: "rgba(56, 189, 248, 0.12)", border: "rgba(56, 189, 248, 0.35)" };
      case "WARN":
        return { color: "#fcd34d", background: "rgba(251, 191, 36, 0.12)", border: "rgba(251, 191, 36, 0.4)" };
      case "ERROR":
        return { color: "#fca5a5", background: "rgba(248, 113, 113, 0.14)", border: "rgba(248, 113, 113, 0.42)" };
      default: {
        const unexpected: never = level;
        return unexpected;
      }
    }
  },
  match: {
    background: "rgba(250, 204, 21, 0.34)",
    activeBackground: "#f59e0b",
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
  const palette: LogPalette = terminal
    ? TERMINAL_PALETTE
    : {
        timestamp: token.colorTextTertiary,
        message: token.colorText,
        chip: (level) => tokenChip(level, token),
        match: {
          background: token.colorWarningBg,
          activeBackground: token.colorWarning,
        },
      };
  const shown = errorsOnly ? lines.filter((line) => line.isError) : lines;
  return (
    <div className="attempt-log" data-variant={terminal ? "terminal" : "default"} style={{ minWidth: "max-content" }}>
      {errorsOnly && lines.length > 0 && shown.length === 0 ? (
        <p style={{ margin: 0, fontSize: 11, lineHeight: "20px", color: palette.timestamp }}>
          No error lines.
        </p>
      ) : null}
      {shown.map((row) => {
        const lineMatches = byLine.get(row.index) ?? [];
        const isActiveError = activeErrorLine === row.index;
        const errorBackground = isActiveError
          ? "rgba(248, 113, 113, 0.22)"
          : row.isError && errorsOnly
            ? "rgba(248, 113, 113, 0.08)"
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
              boxShadow: isActiveError ? "inset 2px 0 0 #f87171" : undefined,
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
              fontFamily={token.fontFamily}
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
  matchPalette: { background: string; activeBackground: string };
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
              color: "inherit",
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

type ThemeToken = ReturnType<typeof theme.useToken>["token"];

function tokenChip(level: LogLevel, token: ThemeToken): { color: string; background: string; border: string } {
  switch (level) {
    case "DEBUG":
      return {
        color: token.colorTextTertiary,
        background: token.colorFillTertiary,
        border: token.colorBorder,
      };
    case "INFO":
      return {
        color: token.colorInfo,
        background: token.colorInfoBg,
        border: token.colorInfoBorder,
      };
    case "WARN":
      return {
        color: token.colorWarning,
        background: token.colorWarningBg,
        border: token.colorWarningBorder,
      };
    case "ERROR":
      return {
        color: token.colorError,
        background: token.colorErrorBg,
        border: token.colorErrorBorder,
      };
    default: {
      const unexpected: never = level;
      return unexpected;
    }
  }
}
