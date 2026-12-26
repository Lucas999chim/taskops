import { describe, expect, it } from "vitest";

import { filterUserLogLines, parseLogLines } from "./logLines";

describe("parseLogLines", () => {
  it("returns no rows for empty text", () => {
    expect(parseLogLines("")).toEqual([]);
  });

  it("splits a prefixed line into timestamp, level, channel and message", () => {
    const rows = parseLogLines(
      "[2026-01-02T03:04:05.678Z] ERROR - boom\n" +
        "[2026-01-02T03:04:06.000Z] WARN [USER] - careful\n" +
        "[2026-01-02T03:04:07.000Z] INFO [TECH] - internal\n",
    );
    expect(rows).toEqual([
      {
        key: "0",
        timestamp: "2026-01-02T03:04:05.678Z",
        level: "ERROR",
        channel: "technical",
        message: "boom",
      },
      {
        key: "1",
        timestamp: "2026-01-02T03:04:06.000Z",
        level: "WARN",
        channel: "user",
        message: "careful",
      },
      {
        key: "2",
        timestamp: "2026-01-02T03:04:07.000Z",
        level: "INFO",
        channel: "technical",
        message: "internal",
      },
    ]);
  });

  it("keeps a plain line as a technical INFO row without a timestamp (fail-closed)", () => {
    expect(parseLogLines("just text")).toEqual([
      {
        key: "0",
        timestamp: null,
        level: "INFO",
        channel: "technical",
        message: "just text",
      },
    ]);
  });

  it("treats an unknown level as an unprefixed technical line", () => {
    const line = "[2026-01-02T03:04:05.678Z] TRACE - not a level";
    expect(parseLogLines(line)).toEqual([
      {
        key: "0",
        timestamp: null,
        level: "INFO",
        channel: "technical",
        message: line,
      },
    ]);
  });

  it("strips a trailing carriage return from CRLF input", () => {
    expect(parseLogLines("first\r\nsecond\r\n")).toEqual([
      {
        key: "0",
        timestamp: null,
        level: "INFO",
        channel: "technical",
        message: "first",
      },
      {
        key: "1",
        timestamp: null,
        level: "INFO",
        channel: "technical",
        message: "second",
      },
    ]);
  });

  it("keeps a final line that has no trailing newline", () => {
    expect(parseLogLines("one\ntwo")).toHaveLength(2);
  });
});

describe("filterUserLogLines", () => {
  it("keeps only [USER] lines and drops untagged, [TECH], and plain legacy lines", () => {
    const raw = [
      "[2026-01-02T03:04:05.000Z] INFO - started python",
      "[2026-01-02T03:04:05.100Z] INFO [USER] - Printed report ready",
      "[2026-01-02T03:04:05.200Z] INFO [TECH] - internal diagnostic",
      "legacy untagged line",
      "[2026-01-02T03:04:05.300Z] INFO [USER] - Row count: 42",
      "[2026-01-02T03:04:05.400Z] ERROR - Traceback: secret",
    ].join("\n");
    expect(filterUserLogLines(raw)).toBe(
      "[2026-01-02T03:04:05.100Z] INFO [USER] - Printed report ready\n" +
        "[2026-01-02T03:04:05.300Z] INFO [USER] - Row count: 42\n",
    );
    expect(filterUserLogLines("legacy only\n[2026-01-02T03:04:05.000Z] INFO - tech\n")).toBe("");
    expect(filterUserLogLines("")).toBe("");
  });
});
