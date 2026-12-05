"use client";

import { parseLogLines, type LogLevel } from "@/lib/logLines";
import { theme } from "@/components/ui/kit";

type LogPalette = { timestamp: string; message: string; chip: (level: LogLevel) => { color: string; background: string; border: string } };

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
};

export function AttemptLog({ text, terminal = false }: { text: string; terminal?: boolean }) {
  const { token } = theme.useToken();
  const rows = parseLogLines(text);
  const palette: LogPalette = terminal
    ? TERMINAL_PALETTE
    : {
        timestamp: token.colorTextTertiary,
        message: token.colorText,
        chip: (level) => tokenChip(level, token),
      };
  return (
    <div className="attempt-log" data-variant={terminal ? "terminal" : "default"} style={{ minWidth: "max-content" }}>
      {rows.map((row) => (
        <div
          key={row.key}
          style={{
            display: "grid",
            gridTemplateColumns: "188px 56px auto",
            columnGap: 8,
            alignItems: "start",
            padding: "1px 0",
            fontSize: 12,
            lineHeight: "20px",
          }}
        >
          <span
            style={{
              color: palette.timestamp,
              fontFamily: token.fontFamilyCode,
              whiteSpace: "pre",
            }}
          >
            {row.timestamp ?? ""}
          </span>
          <LevelChip level={row.level} paint={palette.chip(row.level)} fontFamily={token.fontFamily} />
          <span
            style={{
              color: palette.message,
              fontFamily: token.fontFamilyCode,
              whiteSpace: "pre",
            }}
          >
            {row.message === "" ? "\u00a0" : row.message}
          </span>
        </div>
      ))}
    </div>
  );
}

function LevelChip({
  level,
  paint,
  fontFamily,
}: {
  level: LogLevel;
  paint: { color: string; background: string; border: string };
  fontFamily: string;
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
      {level}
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
