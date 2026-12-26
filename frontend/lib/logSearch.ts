import { parseLogLines, type LogChannel, type LogLevel } from "@/lib/logLines";
import type { RunLogNode } from "@/lib/taskWorkspace";

/**
 * A line counts as an error when it carries the ERROR token (including the
 * standard `[UTC] ERROR - ...` attempt-log prefix), a Python traceback, or a
 * non-zero exit notice. Matching stays case-sensitive so ordinary INFO text
 * that merely mentions "error" is not swept into Errors only.
 */
export const ERROR_LINE_PATTERN = /\bERROR\b|Traceback|failed with exit code/;

/** One rendered log line with its raw text for keyword search. */
export type DisplayLine = {
  index: number;
  raw: string;
  timestamp: string | null;
  level: LogLevel;
  channel: LogChannel;
  message: string;
  isError: boolean;
};

/** A line that belongs to one node segment (or one single log view). */
export type LogLine = {
  nodeId: string;
  lineIndex: number;
  raw: string;
  isError: boolean;
};

/** One keyword occurrence. `index` is the ordinal across the whole search. */
export type LogMatch = {
  index: number;
  nodeId: string;
  lineIndex: number;
  start: number;
  end: number;
};

export type HighlightSegment = {
  text: string;
  matchIndex: number | null;
};

/**
 * Parse one attempt log for display and search. A matched prefix line is
 * rebuilt as `[timestamp] LEVEL - message`, the same raw shape the backend
 * wrote; any other line is kept whole as legacy plain text.
 */
export function displayLines(text: string): DisplayLine[] {
  return parseLogLines(text).map((row, index) => {
    const raw =
      row.timestamp === null
        ? row.message
        : `[${row.timestamp}] ${row.level} - ${row.message}`;
    return {
      index,
      raw,
      timestamp: row.timestamp,
      level: row.level,
      channel: row.channel,
      message: row.message,
      isError: ERROR_LINE_PATTERN.test(raw),
    };
  });
}

export function linesForNode(nodeId: string, text: string): LogLine[] {
  return displayLines(text).map((line) => ({
    nodeId,
    lineIndex: line.index,
    raw: line.raw,
    isError: line.isError,
  }));
}

export function collectLogLines(nodes: readonly RunLogNode[]): LogLine[] {
  const lines: LogLine[] = [];
  for (const node of nodes) {
    lines.push(...linesForNode(node.node_id, node.log));
  }
  return lines;
}

/**
 * Case-insensitive keyword matches across the supplied lines, in reading
 * order. With `errorsOnly`, lines outside the error set are skipped so the
 * count and Prev/Next stay in step with the filtered view.
 */
export function findMatches(
  lines: readonly LogLine[],
  query: string,
  options: { errorsOnly?: boolean } = {},
): LogMatch[] {
  const needle = query.trim();
  if (needle === "") return [];
  const pattern = new RegExp(escapeRegExp(needle), "gi");
  const matches: LogMatch[] = [];
  for (const line of lines) {
    if (options.errorsOnly && !line.isError) continue;
    for (const found of line.raw.matchAll(pattern)) {
      const start = found.index ?? 0;
      matches.push({
        index: matches.length,
        nodeId: line.nodeId,
        lineIndex: line.lineIndex,
        start,
        end: start + found[0].length,
      });
    }
  }
  return matches;
}

export function groupMatchesByLine(
  matches: readonly LogMatch[],
): Map<number, LogMatch[]> {
  const grouped = new Map<number, LogMatch[]>();
  for (const match of matches) {
    const existing = grouped.get(match.lineIndex);
    if (existing) existing.push(match);
    else grouped.set(match.lineIndex, [match]);
  }
  return grouped;
}

/**
 * Split one slice of a raw line into plain and matched text. `baseOffset`
 * is where `text` starts in the raw line, so timestamp, level chip, and
 * message share the same match offsets as the whole-line search.
 */
export function highlightSegments(
  text: string,
  baseOffset: number,
  matches: readonly LogMatch[],
): HighlightSegment[] {
  if (text === "") return [];
  const end = baseOffset + text.length;
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    const from = Math.max(match.start, baseOffset) - baseOffset;
    const to = Math.min(match.end, end) - baseOffset;
    if (from >= to || from < cursor) continue;
    if (from > cursor) {
      segments.push({ text: text.slice(cursor, from), matchIndex: null });
    }
    segments.push({ text: text.slice(from, to), matchIndex: match.index });
    cursor = to;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), matchIndex: null });
  }
  return segments;
}

/** Scroll only the log viewport so the target sits near its vertical center. */
export function scrollLogTarget(
  container: HTMLElement | null,
  element: Element | null,
): void {
  if (!container || !element) return;
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const top = elementRect.top - containerRect.top + container.scrollTop;
  container.scrollTop = Math.max(
    0,
    top - container.clientHeight / 2 + elementRect.height / 2,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
