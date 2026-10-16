"use client";

import { parseLogLines, type LogLevel } from "@/lib/logLines";
import { theme } from "antd";

export function AttemptLog({ text }: { text: string }) {
  const { token } = theme.useToken();
  const rows = parseLogLines(text);
  return (
    <div style={{ minWidth: "max-content" }}>
      {rows.map((row) =>
        row.timestamp && row.level ? (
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
              {row.timestamp}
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
        ) : (
          <div
            key={row.key}
            style={{
              padding: "1px 0",
              color: token.colorText,
              fontFamily: token.fontFamilyCode,
              fontSize: 12,
              lineHeight: "20px",
              whiteSpace: "pre",
            }}
          >
            {row.message === "" ? "\u00a0" : row.message}
          </div>
        ),
      )}
    </div>
  );
}

function LevelChip({ level }: { level: LogLevel }) {
  const { token } = theme.useToken();
  const paint = levelPaint(level);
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

function levelPaint(level: LogLevel): { color: string; background: string; border: string } {
  switch (level) {
    case "DEBUG":
      return { color: "#4B5563", background: "#F3F4F6", border: "#D1D5DB" };
    case "INFO":
      return { color: "#1D4ED8", background: "#EFF6FF", border: "#BFDBFE" };
    case "WARN":
      return { color: "#B45309", background: "#FFFBEB", border: "#FDE68A" };
    case "ERROR":
      return { color: "#B91C1C", background: "#FEF2F2", border: "#FECACA" };
    default: {
      const unexpected: never = level;
      return unexpected;
    }
  }
}
