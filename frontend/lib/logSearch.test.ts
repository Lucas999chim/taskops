import { describe, expect, it } from "vitest";

import {
  ERROR_LINE_PATTERN,
  collectLogLines,
  displayLines,
  findMatches,
  groupMatchesByLine,
  highlightSegments,
  linesForNode,
} from "./logSearch";
import type { RunLogNode } from "./taskWorkspace";

function logNode(nodeId: string, log: string): RunLogNode {
  return {
    node_id: nodeId,
    label: nodeId,
    operator_type: "bash",
    attempt_id: 1,
    attempt_number: 1,
    retry_index: 0,
    status: "success",
    started_at: null,
    finished_at: null,
    duration_ms: 1,
    error: null,
    log,
    log_truncated: false,
    log_omitted: false,
    log_bytes: log.length,
    failure_cause: null,
  };
}

describe("displayLines", () => {
  it("reconstructs prefixed lines and keeps legacy lines whole", () => {
    const lines = displayLines(
      [
        "[2026-10-16T05:55:01.123Z] INFO - started bash",
        "legacy plain line",
        "[2026-10-16T05:55:01.123Z] ERROR - bash exited with code 1",
      ].join("\n") + "\n",
    );
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({
      index: 0,
      timestamp: "2026-10-16T05:55:01.123Z",
      level: "INFO",
      message: "started bash",
      raw: "[2026-10-16T05:55:01.123Z] INFO - started bash",
      isError: false,
    });
    expect(lines[1]).toMatchObject({
      index: 1,
      timestamp: null,
      message: "legacy plain line",
      raw: "legacy plain line",
      isError: false,
    });
    expect(lines[2].isError).toBe(true);
  });

  it("recognises the ERROR prefix, Traceback, and failed with exit code", () => {
    expect(ERROR_LINE_PATTERN.test("[2026-10-16T05:55:01.123Z] ERROR - bash failed: timeout")).toBe(
      true,
    );
    expect(ERROR_LINE_PATTERN.test("[2026-10-16T05:55:01.123Z] INFO - Traceback (most recent call last):")).toBe(
      true,
    );
    expect(ERROR_LINE_PATTERN.test("[2026-10-16T05:55:01.123Z] INFO - child failed with exit code 2")).toBe(
      true,
    );
    expect(ERROR_LINE_PATTERN.test("[2026-10-16T05:55:01.123Z] WARN - no errors detected")).toBe(
      false,
    );
    expect(ERROR_LINE_PATTERN.test("[2026-10-16T05:55:01.123Z] INFO - error count is 0")).toBe(
      false,
    );
  });
});

describe("findMatches", () => {
  const lines = [
    ...linesForNode(
      "a",
      [
        "[2026-10-16T05:55:01.123Z] INFO - Needle one needle two",
        "[2026-10-16T05:55:02.123Z] ERROR - boom needle",
      ].join("\n"),
    ),
    ...linesForNode(
      "b",
      [
        "[2026-10-16T05:55:03.123Z] INFO - NEEDLE three",
        "[2026-10-16T05:55:04.123Z] INFO - nothing here",
      ].join("\n"),
    ),
  ];

  it("finds case-insensitive occurrences in reading order with stable ordinals", () => {
    const matches = findMatches(lines, "needle");
    expect(matches.map((match) => match.index)).toEqual([0, 1, 2, 3]);
    expect(matches.map((match) => [match.nodeId, match.lineIndex])).toEqual([
      ["a", 0],
      ["a", 0],
      ["a", 1],
      ["b", 0],
    ]);
    expect(matches[0].start).toBeGreaterThan(0);
    expect(lines[0].raw.slice(matches[0].start, matches[0].end)).toBe("Needle");
    expect(lines[2].raw.slice(matches[3].start, matches[3].end)).toBe("NEEDLE");
  });

  it("trims the query and returns nothing for a blank one", () => {
    expect(findMatches(lines, "  needle  ")).toHaveLength(4);
    expect(findMatches(lines, "")).toEqual([]);
    expect(findMatches(lines, "   ")).toEqual([]);
  });

  it("treats regex characters as literal text", () => {
    const literal = linesForNode(
      "a",
      "[2026-10-16T05:55:01.123Z] INFO - cost is $1.50 (approx) a+b [x]",
    );
    expect(findMatches(literal, "$1.50 (approx) a+b [x]")).toHaveLength(1);
    expect(findMatches(literal, ".50")).toHaveLength(1);
    expect(findMatches(literal, ".*")).toHaveLength(0);
  });

  it("skips non-error lines when errorsOnly is requested", () => {
    const matches = findMatches(lines, "needle", { errorsOnly: true });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      index: 0,
      nodeId: "a",
      lineIndex: 1,
    });
  });
});

describe("collectLogLines", () => {
  it("concatenates every node segment in order", () => {
    const lines = collectLogLines([
      logNode("a", "[2026-10-16T05:55:01.123Z] INFO - one"),
      logNode("b", "[2026-10-16T05:55:02.123Z] ERROR - two"),
    ]);
    expect(lines.map((line) => [line.nodeId, line.lineIndex, line.isError])).toEqual([
      ["a", 0, false],
      ["b", 0, true],
    ]);
  });
});

describe("highlightSegments", () => {
  it("splits a message slice into highlighted and plain segments", () => {
    const line = "[2026-10-16T05:55:01.123Z] INFO - needle and NEEDLE";
    const matches = findMatches(linesForNode("a", line), "needle");
    const message = "needle and NEEDLE";
    const messageBase = line.length - message.length;
    const segments = highlightSegments(message, messageBase, matches);
    expect(segments).toEqual([
      { text: "needle", matchIndex: 0 },
      { text: " and ", matchIndex: null },
      { text: "NEEDLE", matchIndex: 1 },
    ]);
  });

  it("highlights occurrences inside the level chip and ignores other offsets", () => {
    const line = "[2026-10-16T05:55:01.123Z] ERROR - boom";
    const matches = findMatches(linesForNode("a", line), "error");
    expect(matches).toHaveLength(1);
    const level = "ERROR";
    const levelBase = 3 + "2026-10-16T05:55:01.123Z".length;
    expect(highlightSegments(level, levelBase, matches)).toEqual([
      { text: "ERROR", matchIndex: 0 },
    ]);
    expect(highlightSegments("boom", levelBase + level.length + 3, matches)).toEqual([
      { text: "boom", matchIndex: null },
    ]);
  });

  it("groups matches by line while preserving their global ordinals", () => {
    const lines = linesForNode(
      "a",
      [
        "[2026-10-16T05:55:01.123Z] INFO - needle needle",
        "[2026-10-16T05:55:02.123Z] INFO - needle",
      ].join("\n"),
    );
    const grouped = groupMatchesByLine(findMatches(lines, "needle"));
    expect(grouped.get(0)?.map((match) => match.index)).toEqual([0, 1]);
    expect(grouped.get(1)?.map((match) => match.index)).toEqual([2]);
  });

  it("returns no segments for empty text", () => {
    expect(highlightSegments("", 0, [])).toEqual([]);
  });
});
