export const SESSION_COOKIE = "session";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function backendBase(): string {
  const base = process.env.API_BASE_URL ?? process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";
  return base.replace(/\/+$/, "");
}

export function isStateChanging(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

function forwardedProtocol(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded) return forwarded.split(",")[0].trim().toLowerCase();
  return new URL(request.url).protocol.replace(":", "").toLowerCase();
}

function expectedOrigin(request: Request): string | null {
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!host) return null;
  return `${forwardedProtocol(request)}://${host}`;
}

export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const expected = expectedOrigin(request);
  if (expected === null) return false;
  try {
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

export function isSecureRequest(request: Request): boolean {
  return forwardedProtocol(request) === "https";
}

export function sessionCookieOptions(request: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isSecureRequest(request),
    path: "/",
  };
}

export function clearedSessionCookieOptions(request: Request) {
  return {
    ...sessionCookieOptions(request),
    maxAge: 0,
  };
}
