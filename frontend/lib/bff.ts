export const SESSION_COOKIE = "session";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// Read-only BFF routes that must work before a session exists (the login
// screen renders the public environment badge before signing in).
const PUBLIC_BFF_PATHS = new Set(["/api/system/env", "/api/system/brand-icon"]);
const DEFAULT_SESSION_TTL_HOURS = 12;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
export const DEFAULT_AUTH_PROBE_TIMEOUT_MS = 15_000;

export function backendBase(): string {
  const base = process.env.API_BASE_URL ?? process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";
  return base.replace(/\/+$/, "");
}

export function upstreamTimeoutMs(fallback = DEFAULT_UPSTREAM_TIMEOUT_MS): number {
  const raw = process.env.BFF_UPSTREAM_TIMEOUT_MS?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.round(parsed) : fallback;
}

export class UpstreamTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Upstream API request timed out after ${timeoutMs}ms`);
    this.name = "UpstreamTimeoutError";
  }
}

export interface UpstreamFetchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Fetch an upstream backend URL with a timeout covering only response headers.
 * The timer is cleared as soon as fetch() resolves so streaming downloads are
 * never aborted mid-body. Caller aborts propagate without turning into timeouts.
 */
export async function upstreamFetch(
  url: string | URL,
  init: RequestInit = {},
  options: UpstreamFetchOptions = {},
): Promise<Response> {
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 1
      ? Math.round(options.timeoutMs)
      : upstreamTimeoutMs();
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const callerSignal = options.signal ?? init.signal ?? undefined;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw new UpstreamTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

export function upstreamErrorResponse(error: unknown): Response {
  const timedOut = error instanceof UpstreamTimeoutError;
  const status = timedOut ? 504 : 502;
  const detail = timedOut
    ? "Upstream API request timed out"
    : "Upstream API unavailable";
  const headers = new Headers({ "content-type": "application/json" });
  applyPrivateNoStore(headers);
  return new Response(JSON.stringify({ detail }), { status, headers });
}

const FORWARDED_BROWSER_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "x-design-lease",
] as const;

/**
 * Forward only browser headers the API understands. Cookies, Host and any
 * client-supplied Authorization stay behind: the BFF substitutes the session
 * cookie for a Bearer token of its own.
 */
export function forwardedBrowserHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_BROWSER_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

export function isStateChanging(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

export function isPublicBffRequest(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  return (upper === "GET" || upper === "HEAD") && PUBLIC_BFF_PATHS.has(pathname);
}

/**
 * Return the client address to forward to the API as X-Real-IP.
 *
 * nginx overwrites X-Real-IP from $remote_addr, so a value that reaches the
 * BFF is the peer address the proxy saw. Without it, Next.js fills
 * X-Forwarded-For with the socket peer address when no upstream header exists;
 * take that last hop rather than a client-supplied first entry. The frontend
 * must still stay behind a proxy that overwrites X-Real-IP; a directly
 * exposed Next.js server cannot distinguish a forged header from the socket.
 */
export function clientIp(request: Request): string {
  const realIp = request.headers.get("x-real-ip")?.split(",")[0]?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map((hop) => hop.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return "unknown";
}

function sessionTtlHours(): number {
  const raw = Number(process.env.SESSION_ABSOLUTE_TTL_HOURS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SESSION_TTL_HOURS;
}

export function sessionMaxAgeSeconds(): number {
  return Math.round(sessionTtlHours() * 60 * 60);
}

/** Authenticated BFF responses must never be cached or shared. */
export function applyPrivateNoStore(headers: Headers): void {
  headers.set("cache-control", "private, no-store");
  const vary = headers.get("vary");
  headers.set("vary", vary ? `${vary}, Cookie` : "Cookie");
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
  const maxAge = sessionMaxAgeSeconds();
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isSecureRequest(request),
    path: "/",
    maxAge,
    // Browsers that ignore Max-Age still get an absolute expiry.
    expires: new Date(Date.now() + maxAge * 1000),
  };
}

export function clearedSessionCookieOptions(request: Request) {
  return {
    ...sessionCookieOptions(request),
    maxAge: 0,
    expires: new Date(0),
  };
}
