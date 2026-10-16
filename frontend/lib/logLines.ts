// Keep this pattern aligned with backend/app/services/logs.py LOG_PREFIX.
const LOG_PREFIX =
  /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\] (DEBUG|INFO|WARN|ERROR) - (.*)$/;

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export type LogRow = {
  key: string;
  timestamp: string | null;
  level: LogLevel | null;
  message: string;
};

export function parseLogLines(text: string): LogRow[] {
  if (text === "") return [];
  const ended = text.endsWith("\n");
  const parts = text.split("\n");
  if (ended) parts.pop();
  return parts.map((part, index) => parseLogLine(part.replace(/\r$/, ""), index));
}

function parseLogLine(line: string, index: number): LogRow {
  const match = LOG_PREFIX.exec(line);
  const timestamp = match?.[1];
  const rawLevel = match?.[2];
  const message = match?.[3];
  if (
    timestamp === undefined ||
    rawLevel === undefined ||
    message === undefined ||
    !isLevel(rawLevel)
  ) {
    return { key: String(index), timestamp: null, level: null, message: line };
  }
  return { key: String(index), timestamp, level: rawLevel, message };
}

function isLevel(value: string): value is LogLevel {
  switch (value) {
    case "DEBUG":
    case "INFO":
    case "WARN":
    case "ERROR":
      return true;
    default:
      return false;
  }
}
