export const API_DOCS_RETURN_KEY = "taskops:api-docs-return-path";

const ORIGIN = "http://taskops.local";
const BLOCKED_PREFIXES = ["/api-docs", "/login", "/api"] as const;

function isBlockedPath(pathname: string): boolean {
  return BLOCKED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Validate an internal return path against Open Redirect payloads.
 * Accepts only single-slash relative TaskOps routes outside /api-docs, /login,
 * and /api. Rejects protocol-relative URLs, schemes, backslashes, and control
 * characters.
 */
export function safeReturnPath(candidate: string | null | undefined): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, ORIGIN);
  } catch {
    return null;
  }
  if (parsed.origin !== ORIGIN) return null;
  if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) {
    return null;
  }
  if (isBlockedPath(parsed.pathname)) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function apiDocsHref(from?: string | null): string {
  const safe = safeReturnPath(from);
  if (!safe || safe === "/") return "/api-docs";
  return `/api-docs?from=${encodeURIComponent(safe)}`;
}

export function readStoredReturnPath(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return safeReturnPath(window.sessionStorage.getItem(API_DOCS_RETURN_KEY));
  } catch {
    return null;
  }
}

export function saveReturnPath(path: string | null | undefined): void {
  if (typeof window === "undefined") return;
  const safe = safeReturnPath(path);
  if (!safe) return;
  try {
    window.sessionStorage.setItem(API_DOCS_RETURN_KEY, safe);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function referrerReturnPath(
  referrer: string | null | undefined,
  currentOrigin: string,
): string | null {
  if (!referrer || !currentOrigin) return null;
  let parsed: URL;
  try {
    parsed = new URL(referrer);
  } catch {
    return null;
  }
  if (parsed.origin !== currentOrigin) return null;
  return safeReturnPath(`${parsed.pathname}${parsed.search}${parsed.hash}`);
}

/**
 * Resolve the target URL for "Back to TaskOps" on /api-docs.
 * When `?from=` is present in the URL, it is authoritative: an invalid or
 * external value falls back straight to "/" instead of consulting storage or
 * document.referrer.
 */
export function resolveApiDocsReturnPath({
  search,
  referrer,
  origin,
  stored,
}: {
  search: string;
  referrer?: string | null;
  origin?: string;
  stored?: string | null;
}): string {
  const params = new URLSearchParams(search);
  if (params.has("from")) {
    return safeReturnPath(params.get("from")) ?? "/";
  }
  const fromStorage = safeReturnPath(stored);
  if (fromStorage) return fromStorage;
  if (origin) {
    const fromReferrer = referrerReturnPath(referrer, origin);
    if (fromReferrer) return fromReferrer;
  }
  return "/";
}
