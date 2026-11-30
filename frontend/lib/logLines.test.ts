import { describe, expect, it } from "vitest";

import { parseLogLines } from "./logLines";

describe("parseLogLines", () => {
  it("returns no rows for empty text", () => {
    expect(parseLogLines("")).toEqual([]);
  });

  it("splits a prefixed line into timestamp, level and message", () => {
    const rows = parseLogLines(
      "[2026-01-02T03:04:05.678Z] ERROR - boom\n[2026-01-02T03:04:06.000Z] WARN - careful\n",
    );
    expect(rows).toEqual([
      {
        key: "0",
        timestamp: "2026-01-02T03:04:05.678Z",
        level: "ERROR",
        message: "boom",
      },
      {
        key: "1",
        timestamp: "2026-01-02T03:04:06.000Z",
        level: "WARN",
        message: "careful",
      },
    ]);
  });

  it("keeps a plain line as an INFO row without a timestamp", () => {
    expect(parseLogLines("just text")).toEqual([
      { key: "0", timestamp: null, level: "INFO", message: "just text" },
    ]);
  });

  it("treats an unknown level as an unprefixed line", () => {
    const line = "[2026-01-02T03:04:05.678Z] TRACE - not a level";
    expect(parseLogLines(line)).toEqual([
      { key: "0", timestamp: null, level: "INFO", message: line },
    ]);
  });

  it("strips a trailing carriage return from CRLF input", () => {
    expect(parseLogLines("first\r\nsecond\r\n")).toEqual([
      { key: "0", timestamp: null, level: "INFO", message: "first" },
      { key: "1", timestamp: null, level: "INFO", message: "second" },
    ]);
  });

  it("keeps a final line that has no trailing newline", () => {
    expect(parseLogLines("one\ntwo")).toHaveLength(2);
  });
});
