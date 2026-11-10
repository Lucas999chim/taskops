"use client";

import { parseLogLines, type LogLevel } from "@/lib/logLines";
import { theme } from "antd";

export function AttemptLog({ text }: { text: string }) {
  const { token } = theme.useToken();
  const rows = parseLogLines(text);
  return (
    <div style={{ minWidth: "max-content" }}>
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
              color: token.colorTextTertiary,
              fontFamily: token.fontFamilyCode,
              whiteSpace: "pre",
            }}
          >
            {row.timestamp ?? ""}
          </span>
          <LevelChip level={row.level} />
          <span
            style={{
              color: token.colorText,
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

function LevelChip({ level }: { level: LogLevel }) {
  const { token } = theme.useToken();
  const paint = levelPaint(level, token);
  return (
    <span
      style={{
        display: "inline-block",
        boxSizing: "border-box",
        width: 56,
        textAlign: "center",
        fontFamily: token.fontFamily,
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

function levelPaint(level: LogLevel, token: ThemeToken): { color: string; background: string; border: string } {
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
