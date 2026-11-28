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
