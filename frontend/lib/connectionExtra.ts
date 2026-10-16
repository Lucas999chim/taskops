export type ConnectionExtraKind = "jdbc" | "ssh";

export type SslChoice = "default" | "on" | "off";

export type ParsedExtra =
  | { ok: true; value: Record<string, unknown> | null }
  | { ok: false; error: string };

export function parseExtraText(text: string): ParsedExtra {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "Extra is not valid JSON." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Extra must be a JSON object, for example { "connect_timeout": 10 }.',
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

export function formatExtra(extra: Record<string, unknown>): string {
  return JSON.stringify(extra, null, 2);
}

export function applyExtraChange(
  text: string,
  change: (extra: Record<string, unknown>) => Record<string, unknown>,
): string | null {
  const parsed = parseExtraText(text);
  if (!parsed.ok) return null;
  return formatExtra(change({ ...(parsed.value ?? {}) }));
}

export function readTimeout(extra: Record<string, unknown>): number | null {
  if (isWhole(extra.connect_timeout)) return extra.connect_timeout;
  if (isWhole(extra.timeout)) return extra.timeout;
  return null;
}

export function withTimeout(
  extra: Record<string, unknown>,
  seconds: number | null,
): Record<string, unknown> {
  const next = { ...extra };
  if (seconds === null) {
    if (isWhole(next.connect_timeout)) delete next.connect_timeout;
    if (isWhole(next.timeout)) delete next.timeout;
    return next;
  }
  if (isWhole(next.connect_timeout) || !isWhole(next.timeout)) {
    next.connect_timeout = seconds;
    return next;
  }
  next.timeout = seconds;
  return next;
}

export function readSsl(extra: Record<string, unknown>): SslChoice | null {
  if (!("ssl" in extra)) return "default";
  if (extra.ssl === true) return "on";
  if (extra.ssl === false) return "off";
  return null;
}

export function withSsl(extra: Record<string, unknown>, choice: SslChoice): Record<string, unknown> {
  const next = { ...extra };
  switch (choice) {
    case "default":
      delete next.ssl;
      return next;
    case "on":
      next.ssl = true;
      return next;
    case "off":
      next.ssl = false;
      return next;
    default: {
      const unexpected: never = choice;
      return unexpected;
    }
  }
}

export function readProxy(kind: ConnectionExtraKind, extra: Record<string, unknown>): string {
  switch (kind) {
    case "jdbc":
      return typeof extra.proxy === "string" ? extra.proxy : "";
    case "ssh":
      if (typeof extra.proxy_jump === "string") return extra.proxy_jump;
      if (typeof extra.proxy === "string") return extra.proxy;
      return "";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function withProxy(
  kind: ConnectionExtraKind,
  extra: Record<string, unknown>,
  text: string,
): Record<string, unknown> {
  const next = { ...extra };
  switch (kind) {
    case "jdbc":
      if (text === "") {
        if (typeof next.proxy === "string") delete next.proxy;
        return next;
      }
      next.proxy = text;
      return next;
    case "ssh":
      if (text === "") {
        if (typeof next.proxy_jump === "string") delete next.proxy_jump;
        if (typeof next.proxy === "string") delete next.proxy;
        return next;
      }
      if (typeof next.proxy_jump === "string" || typeof next.proxy !== "string") {
        next.proxy_jump = text;
        return next;
      }
      next.proxy = text;
      return next;
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function hasCustomSsl(extra: Record<string, unknown>): boolean {
  return "ssl" in extra && typeof extra.ssl !== "boolean";
}

export function hasNonTextProxy(extra: Record<string, unknown>): boolean {
  return "proxy" in extra && typeof extra.proxy !== "string";
}

function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}
