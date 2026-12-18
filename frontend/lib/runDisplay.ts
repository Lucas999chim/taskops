export type DisplayKind = "formal" | "debug" | "try" | "dry";

export type ListKind = "formal" | "debug" | "dry";

export function readDisplayKind(value: unknown): DisplayKind | null {
  switch (value) {
    case "formal":
    case "debug":
    case "try":
    case "dry":
      return value;
    default:
      return null;
  }
}

export function readListKind(value: unknown): ListKind | null {
  switch (value) {
    case "formal":
    case "debug":
    case "dry":
      return value;
    default:
      return null;
  }
}

export function triggerLabel(run: {
  scheduled?: boolean;
  kind?: DisplayKind;
  triggered_by?: string | null;
}): string {
  if (run.scheduled) return "Schedule";
  if (run.kind === "dry") return "Dry run";
  if (run.kind === "debug") return "Debug";
  if (run.kind === "try") return "Try run";
  if (run.triggered_by && run.triggered_by.startsWith("service:")) return "API";
  return "Manual";
}

export function kindLabel(kind: DisplayKind): string | null {
  switch (kind) {
    case "formal":
      return null;
    case "debug":
      return "Debug";
    case "try":
      return "Try";
    case "dry":
      return "Dry run";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export const MACAU_ZONE = "Asia/Macau";

export function formatInZone(value: string | null | undefined, zone: string): string {
  if (!value) return "—";
  const date = parseUtc(value);
  if (date === null) return "—";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  return `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}:${pick("second")} ${zone}`;
}

export function formatInMacau(value: string | null | undefined): string {
  return formatInZone(value, MACAU_ZONE);
}

/** Full Macau timestamp for table cells: ``YYYY-MM-DD HH:mm:ss``. */
export function formatMacauCompact(value: string | null | undefined): string {
  if (!value) return "—";
  const date = parseUtc(value);
  if (date === null) return "—";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: MACAU_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  return `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}:${pick("second")}`;
}

/** Full Macau timestamp plus relative time for a hover tooltip. */
export function timestampTitle(
  value: string | null | undefined,
  now: number,
): string {
  return `${formatInMacau(value)} · ${formatRelativeTime(value, now)}`;
}

/** Amber delay badge text: only meaningful above five seconds. */
export function queueDelayLabel(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || ms <= 5000) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `+${seconds}s`;
  const wholeMinutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (wholeMinutes < 60) {
    return rest === 0 ? `+${wholeMinutes}m` : `+${wholeMinutes}m ${rest}s`;
  }
  const hours = Math.floor(wholeMinutes / 60);
  return `+${hours}h ${wholeMinutes % 60}m`;
}

export function queueDelayTooltip(
  label: string,
  scheduledFor: string | null | undefined,
): string {
  const waited = label.slice(1);
  return scheduledFor
    ? `Started ${waited} after the scheduled time`
    : `Started ${waited} after the run was queued`;
}


export function macauWallToIso(text: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:00+08:00`;
  const expected = `${year}-${month}-${day} ${hour}:${minute}:00 ${MACAU_ZONE}`;
  if (formatInMacau(iso) !== expected) return null;
  return iso;
}

function parseUtc(value: string): Date | null {
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  const date = new Date(hasZone ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

export function parseRunTime(value: string | null | undefined): Date | null {
  if (!value) return null;
  return parseUtc(value);
}

export function formatDurationMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const wholeMinutes = Math.floor(seconds / 60);
  const restSeconds = Math.round(seconds % 60);
  if (wholeMinutes < 60) return `${wholeMinutes}m ${restSeconds}s`;
  const hours = Math.floor(wholeMinutes / 60);
  return `${hours}h ${wholeMinutes % 60}m`;
}

export function formatRelativeTime(value: string | null | undefined, now: number): string {
  const date = parseRunTime(value);
  if (!date) return "—";
  const diff = Math.max(0, now - date.getTime());
  if (diff < 10_000) return "just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return `${Math.floor(diff / 1000)}s ago`;
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
