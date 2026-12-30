import { isSessionEnding } from "@/lib/session";

export const DEFAULT_QUERY_TTL_MS = 5 * 60 * 1000;
export const MAX_TASK_DETAIL_ENTRIES = 25;
export const MAX_TASK_SUB_ENTRIES = 50;
export const MAX_LIST_ENTRIES = 40;
export const MAX_CACHE_APPROX_BYTES = 1024 * 1024;

type CacheBucket = "task-detail" | "task-schedule" | "task-sub" | "list";

type CacheEntry = {
  data: unknown;
  owner: string | null;
  epoch: number;
  updatedAt: number;
  ttlMs: number;
  bucket: CacheBucket;
  approxBytes: number;
};

const BUCKET_LIMITS: Record<CacheBucket, number> = {
  "task-detail": MAX_TASK_DETAIL_ENTRIES,
  "task-schedule": MAX_TASK_DETAIL_ENTRIES,
  "task-sub": MAX_TASK_SUB_ENTRIES,
  list: MAX_LIST_ENTRIES,
};

// Strictly in-memory per browser tab. Never persisted to localStorage or sessionStorage.
const entries = new Map<string, CacheEntry>();
let activeOwner: string | null = null;
let sessionEpoch = 0;
// Allows pre-/auth/me writes during initial page bootstrap to bind to the first
// confirmed owner on this tab. Permanently disabled after clearQueryCache()
// (logout, 401, or account switch) so post-logout/stale writes can never be adopted.
let allowUnownedBootstrap = true;
// First account observed through X-TaskOps-User during cold start. A later
// response naming a different account clears earlier bootstrap entries so they
// can never be adopted by the new owner.
let bootstrapOwner: string | null = null;
let totalApproxBytes = 0;

function bucketOf(key: string): CacheBucket {
  if (key.startsWith("task-detail:")) return "task-detail";
  if (key.startsWith("task-schedule:")) return "task-schedule";
  if (key.startsWith("task-runs:") || key.startsWith("task-versions:") || key.startsWith("task-schema:")) {
    return "task-sub";
  }
  return "list";
}

function estimateBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized ? serialized.length * 2 : 0;
  } catch {
    return 0;
  }
}

function deleteEntry(key: string): boolean {
  const existing = entries.get(key);
  if (!existing) return false;
  entries.delete(key);
  totalApproxBytes = Math.max(0, totalApproxBytes - existing.approxBytes);
  return true;
}

function enforceLimits(bucket: CacheBucket) {
  const limit = BUCKET_LIMITS[bucket];
  let bucketCount = 0;
  for (const entry of entries.values()) {
    if (entry.bucket === bucket) bucketCount += 1;
  }
  if (bucketCount > limit) {
    for (const [key, entry] of entries) {
      if (bucketCount <= limit) break;
      if (entry.bucket !== bucket) continue;
      deleteEntry(key);
      bucketCount -= 1;
    }
  }
  while (totalApproxBytes > MAX_CACHE_APPROX_BYTES && entries.size > 0) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    deleteEntry(oldest);
  }
}

export function getQueryCacheEpoch(): number {
  return sessionEpoch;
}

export function getQueryCacheOwner(): string | null {
  return activeOwner;
}

export function clearQueryCache(): void {
  entries.clear();
  totalApproxBytes = 0;
  activeOwner = null;
  bootstrapOwner = null;
  allowUnownedBootstrap = false;
  sessionEpoch += 1;
}

function resetBootstrapEntries(): void {
  // Keep cold-start adoption enabled, but invalidate every in-flight write
  // started before the conflicting account response arrived.
  entries.clear();
  totalApproxBytes = 0;
  bootstrapOwner = null;
  sessionEpoch += 1;
}

function normalizeResponseUser(responseUser: string | null | undefined): string | null {
  if (typeof responseUser !== "string") return null;
  const trimmed = responseUser.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Enforce the authenticated response account reported by X-TaskOps-User.
 * A response from a different account is never allowed to populate or keep
 * another account's cache.
 */
export function observeQueryCacheResponseUser(
  responseUser: string | null | undefined,
): boolean {
  const username = normalizeResponseUser(responseUser);
  if (username === null) return true;
  if (isSessionEnding()) return false;
  if (activeOwner !== null) {
    if (username !== activeOwner) {
      clearQueryCache();
      return false;
    }
    return true;
  }
  if (!allowUnownedBootstrap) return false;
  if (bootstrapOwner === null) {
    bootstrapOwner = username;
    return true;
  }
  if (bootstrapOwner !== username) {
    resetBootstrapEntries();
    bootstrapOwner = username;
    return false;
  }
  return true;
}

export function setQueryCacheOwner(username: string | null): void {
  if (!username) {
    clearQueryCache();
    return;
  }
  if (activeOwner === null) {
    if (allowUnownedBootstrap) {
      // Cold-start race: bind same-epoch writes captured before /auth/me resolved
      // to the first confirmed session owner on this tab; drop everything else.
      if (bootstrapOwner !== null && bootstrapOwner !== username) {
        entries.clear();
        totalApproxBytes = 0;
        sessionEpoch += 1;
      } else {
        for (const [key, entry] of Array.from(entries.entries())) {
          if (
            (entry.owner === null || entry.owner === username) &&
            entry.epoch === sessionEpoch
          ) {
            entry.owner = username;
          } else {
            deleteEntry(key);
          }
        }
      }
    } else {
      // Post-logout/401/cleared session: never adopt unowned entries.
      clearQueryCache();
    }
    allowUnownedBootstrap = false;
    bootstrapOwner = null;
    activeOwner = username;
    return;
  }
  if (activeOwner !== username) {
    clearQueryCache();
  }
  allowUnownedBootstrap = false;
  bootstrapOwner = null;
  activeOwner = username;
}

export function getQueryCache<T>(key: string): T | undefined {
  if (isSessionEnding()) return undefined;
  if (activeOwner === null && !allowUnownedBootstrap) return undefined;
  const entry = entries.get(key);
  if (!entry) return undefined;
  const ownerMatches =
    activeOwner !== null
      ? entry.owner === activeOwner
      : entry.owner === null || entry.owner === bootstrapOwner;
  if (!ownerMatches || entry.epoch !== sessionEpoch) {
    deleteEntry(key);
    return undefined;
  }
  if (Date.now() - entry.updatedAt > entry.ttlMs) {
    deleteEntry(key);
    return undefined;
  }
  // Touch entry for LRU order (oldest first in Map iteration).
  entries.delete(key);
  entries.set(key, entry);
  return entry.data as T;
}

export function setQueryCache<T>(
  key: string,
  data: T,
  options?: { ttlMs?: number; epoch?: number; responseUser?: string | null },
): boolean {
  if (isSessionEnding()) return false;
  const expectedEpoch = options?.epoch ?? sessionEpoch;
  const responseUser = normalizeResponseUser(options?.responseUser);
  if (responseUser !== null) {
    if (activeOwner !== null && responseUser !== activeOwner) {
      clearQueryCache();
      return false;
    }
    if (activeOwner === null) {
      if (!allowUnownedBootstrap) return false;
      if (bootstrapOwner !== null && bootstrapOwner !== responseUser) {
        resetBootstrapEntries();
        bootstrapOwner = responseUser;
        return false;
      }
      if (bootstrapOwner === null) bootstrapOwner = responseUser;
    }
  }
  if (activeOwner === null && !allowUnownedBootstrap) return false;
  if (expectedEpoch !== sessionEpoch) return false;
  const approxBytes = estimateBytes(data);
  if (approxBytes > MAX_CACHE_APPROX_BYTES) {
    deleteEntry(key);
    return false;
  }
  deleteEntry(key);
  const bucket = bucketOf(key);
  entries.set(key, {
    data,
    owner: activeOwner ?? bootstrapOwner,
    epoch: sessionEpoch,
    updatedAt: Date.now(),
    ttlMs: options?.ttlMs ?? DEFAULT_QUERY_TTL_MS,
    bucket,
    approxBytes,
  });
  totalApproxBytes += approxBytes;
  enforceLimits(bucket);
  return true;
}

export function evictQueryCache(key: string): void {
  deleteEntry(key);
}

export function invalidateQueryCache(prefixOrKeys: string | readonly string[]): void {
  const targets = typeof prefixOrKeys === "string" ? [prefixOrKeys] : prefixOrKeys;
  for (const key of Array.from(entries.keys())) {
    if (targets.some((prefix) => key === prefix || key.startsWith(prefix))) {
      deleteEntry(key);
    }
  }
}

export function invalidateQueryCacheForStatus(key: string, status: number): void {
  if (status === 401) {
    clearQueryCache();
  } else if (status === 403 || status === 404) {
    deleteEntry(key);
  }
}

/**
 * Automatically invalidate affected cache buckets after mutating API calls.
 * Non-mutating probes (design lock heartbeats, debug/dry-run/try-run, connection tests)
 * are ignored so live editing and testing never flush unrelated views.
 */
export function invalidateQueryCacheForMutation(path: string, method = "POST"): void {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") return;
  const clean = path.split("?")[0];

  if (clean.startsWith("/auth/logout")) {
    clearQueryCache();
    return;
  }
  if (/\/(design-lock|debug|dry-run|try-run|test)$/.test(clean)) {
    return;
  }

  const dagMatch = /^\/dags\/(\d+)(?:\/(.*))?$/.exec(clean);
  if (dagMatch) {
    const id = dagMatch[1];
    const sub = dagMatch[2] ?? "";
    if (sub === "design-lock" || sub === "debug" || sub === "dry-run" || sub === "try-run") return;
    deleteEntry(`task-detail:${id}`);
    deleteEntry(`task-schedule:${id}`);
    deleteEntry(`task-versions:${id}`);
    invalidateQueryCache([
      `task-runs:${id}:`,
      `task-schema:${id}:`,
      "dags:list",
      "dashboard:",
      "runs:",
      "node-runs:",
      "audits:",
    ]);
    return;
  }
  if (clean === "/dags" || clean === "/dags/import") {
    invalidateQueryCache(["dags:list", "folders:list", "dashboard:", "audits:"]);
    return;
  }
  if (clean.startsWith("/folders")) {
    invalidateQueryCache(["folders:list", "dags:list", "task-detail:", "dashboard:", "audits:"]);
    return;
  }
  if (clean.startsWith("/runs") || clean.startsWith("/node-runs")) {
    invalidateQueryCache(["runs:", "node-runs:", "task-runs:", "task-detail:", "dashboard:", "audits:"]);
    return;
  }
  if (clean.startsWith("/variables")) {
    invalidateQueryCache(["variables:list", "audits:"]);
    return;
  }
  if (clean.startsWith("/data-sources")) {
    invalidateQueryCache(["connections:sources", "audits:"]);
    return;
  }
  if (clean.startsWith("/hosts")) {
    invalidateQueryCache(["connections:hosts", "audits:"]);
    return;
  }
  if (clean.startsWith("/http-connections")) {
    invalidateQueryCache(["connections:http", "audits:"]);
    return;
  }
  if (clean.startsWith("/smtp-connections")) {
    invalidateQueryCache(["connections:smtp", "audits:"]);
    return;
  }
  if (clean.startsWith("/users") || clean.startsWith("/local-users")) {
    invalidateQueryCache(["admin:users", "admin:teams", "audits:"]);
    return;
  }
  if (clean.startsWith("/teams")) {
    invalidateQueryCache(["admin:teams", "teams:list", "variables:list", "variables:teams", "audits:"]);
    return;
  }
  if (clean.startsWith("/roles")) {
    invalidateQueryCache(["admin:roles", "audits:"]);
    return;
  }
  if (clean.startsWith("/login-whitelist")) {
    invalidateQueryCache(["admin:login-whitelist", "audits:"]);
    return;
  }
  if (clean.startsWith("/service-accounts")) {
    invalidateQueryCache(["admin:service-accounts", "audits:"]);
    return;
  }
  if (clean.startsWith("/audits")) {
    invalidateQueryCache(["audits:"]);
    return;
  }
  if (clean.startsWith("/admin/settings")) {
    invalidateQueryCache(["dashboard:", "dags:list", "audits:"]);
  }
}

export function getQueryCacheStats(): { entries: number; approxBytes: number; owner: string | null; epoch: number } {
  return {
    entries: entries.size,
    approxBytes: totalApproxBytes,
    owner: activeOwner,
    epoch: sessionEpoch,
  };
}
