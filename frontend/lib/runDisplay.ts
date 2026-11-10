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

export function kindLabel(kind: DisplayKind): string {
  switch (kind) {
    case "formal":
      return "Formal";
    case "debug":
      return "Debug";
    case "try":
      return "Try";
    case "dry":
      return "Dry";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function formatRunTime(value: string | null): string {
  if (!value) return "—";
  const date = parseUtc(value);
  if (date === null) return value;
  const pad = (part: number) => String(part).padStart(2, "0");
  const year = date.getUTCFullYear();
  const month = pad(date.getUTCMonth() + 1);
  const day = pad(date.getUTCDate());
  const hour = pad(date.getUTCHours());
  const minute = pad(date.getUTCMinutes());
  const second = pad(date.getUTCSeconds());
  return `${year}-${month}-${day} ${hour}:${minute}:${second} UTC`;
}

function parseUtc(value: string): Date | null {
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  const date = new Date(hasZone ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}
