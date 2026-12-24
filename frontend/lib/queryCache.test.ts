import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_QUERY_TTL_MS,
  MAX_CACHE_APPROX_BYTES,
  MAX_TASK_DETAIL_ENTRIES,
  clearQueryCache,
  getQueryCache,
  getQueryCacheEpoch,
  getQueryCacheStats,
  invalidateQueryCacheForMutation,
  invalidateQueryCacheForStatus,
  setQueryCache,
  setQueryCacheOwner,
} from "@/lib/queryCache";
import { beginSessionEnd, endSessionEnd } from "@/lib/session";

describe("queryCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    endSessionEnd();
    clearQueryCache();
  });

  afterEach(() => {
    endSessionEnd();
    clearQueryCache();
    vi.useRealTimers();
  });

  it("isolates cached entries per user and wipes on logout or account switch", () => {
    setQueryCacheOwner("alice");
    setQueryCache("task-detail:1", { id: 1, name: "Alice secret" });
    setQueryCache("dags:list", [{ id: 1 }]);
    expect(getQueryCache<{ name: string }>("task-detail:1")?.name).toBe("Alice secret");

    // Switching user clears all previous entries immediately.
    setQueryCacheOwner("bob");
    expect(getQueryCache("task-detail:1")).toBeUndefined();
    expect(getQueryCache("dags:list")).toBeUndefined();
    expect(getQueryCacheStats().entries).toBe(0);

    // Clearing owner on logout also wipes the cache.
    setQueryCache("task-detail:2", { id: 2, name: "Bob task" });
    setQueryCacheOwner(null);
    expect(getQueryCache("task-detail:2")).toBeUndefined();
    expect(getQueryCacheStats().entries).toBe(0);
  });

  it("rejects reads and writes while the session is ending or epoch is stale", () => {
    setQueryCacheOwner("alice");
    const staleEpoch = getQueryCacheEpoch();
    setQueryCache("dags:list", [{ id: 1 }]);

    beginSessionEnd();
    expect(getQueryCache("dags:list")).toBeUndefined();
    expect(setQueryCache("dags:list", [{ id: 2 }])).toBe(false);

    endSessionEnd();
    clearQueryCache();
    setQueryCacheOwner("bob");
    // An in-flight response started under Alice's epoch must never write into Bob's cache.
    expect(setQueryCache("dags:list", [{ id: 99 }], { epoch: staleEpoch })).toBe(false);
    expect(getQueryCache("dags:list")).toBeUndefined();
  });

  it("evicts on 403/404 and clears completely on 401", () => {
    setQueryCacheOwner("alice");
    setQueryCache("task-detail:1", { id: 1 });
    setQueryCache("task-detail:2", { id: 2 });

    invalidateQueryCacheForStatus("task-detail:1", 403);
    expect(getQueryCache("task-detail:1")).toBeUndefined();
    expect(getQueryCache("task-detail:2")).toEqual({ id: 2 });

    invalidateQueryCacheForStatus("task-detail:2", 404);
    expect(getQueryCache("task-detail:2")).toBeUndefined();

    setQueryCache("dags:list", [{ id: 1 }]);
    setQueryCache("dashboard:24h", { ok: true });
    invalidateQueryCacheForStatus("dags:list", 401);
    expect(getQueryCache("dags:list")).toBeUndefined();
    expect(getQueryCache("dashboard:24h")).toBeUndefined();
  });

  it("enforces LRU eviction at MAX_TASK_DETAIL_ENTRIES and expires entries after TTL", () => {
    setQueryCacheOwner("alice");
    for (let i = 1; i <= MAX_TASK_DETAIL_ENTRIES; i += 1) {
      setQueryCache(`task-detail:${i}`, { id: i });
    }
    // Touch task 1 so task 2 becomes the least recently used entry.
    expect(getQueryCache("task-detail:1")).toEqual({ id: 1 });

    setQueryCache(`task-detail:${MAX_TASK_DETAIL_ENTRIES + 1}`, {
      id: MAX_TASK_DETAIL_ENTRIES + 1,
    });
    expect(getQueryCache("task-detail:1")).toEqual({ id: 1 });
    expect(getQueryCache("task-detail:2")).toBeUndefined();

    // TTL expiration.
    vi.advanceTimersByTime(DEFAULT_QUERY_TTL_MS + 1);
    expect(getQueryCache("task-detail:1")).toBeUndefined();
  });

  it("caps approximate memory below MAX_CACHE_APPROX_BYTES", () => {
    setQueryCacheOwner("alice");
    const big = "x".repeat(300_000);
    setQueryCache("dashboard:a", big);
    setQueryCache("dashboard:b", big);
    expect(getQueryCacheStats().approxBytes).toBeLessThanOrEqual(MAX_CACHE_APPROX_BYTES);
    expect(getQueryCache("dashboard:a")).toBeUndefined();
    expect(getQueryCache("dashboard:b")).toBe(big);
  });

  it("invalidates affected caches on mutation and ignores non-mutating probes", () => {
    setQueryCacheOwner("alice");
    setQueryCache("task-detail:10", { id: 10 });
    setQueryCache("task-detail:11", { id: 11 });
    setQueryCache("task-schedule:10", { enabled: true });
    setQueryCache("task-runs:10:p=1", { items: [], total: 0 });
    setQueryCache("task-versions:10", { options: [] });
    setQueryCache("dags:list", [{ id: 10 }, { id: 11 }]);
    setQueryCache("dashboard:24h", { kpis: {} });
    setQueryCache("variables:list", [{ id: 1 }]);
    setQueryCache("connections:sources", [{ id: 1 }]);

    // Lock heartbeats and dry-run/test probes must not flush caches.
    invalidateQueryCacheForMutation("/dags/10/design-lock", "POST");
    invalidateQueryCacheForMutation("/dags/10/debug", "POST");
    invalidateQueryCacheForMutation("/dags/10/dry-run", "POST");
    invalidateQueryCacheForMutation("/dags/10/try-run", "POST");
    invalidateQueryCacheForMutation("/data-sources/1/test", "POST");
    expect(getQueryCache("task-detail:10")).toEqual({ id: 10 });
    expect(getQueryCache("connections:sources")).toEqual([{ id: 1 }]);

    // Mutating task 10 invalidates task 10 + shared lists, leaves task 11 and variables intact.
    invalidateQueryCacheForMutation("/dags/10", "PATCH");
    expect(getQueryCache("task-detail:10")).toBeUndefined();
    expect(getQueryCache("task-schedule:10")).toBeUndefined();
    expect(getQueryCache("task-runs:10:p=1")).toBeUndefined();
    expect(getQueryCache("task-versions:10")).toBeUndefined();
    expect(getQueryCache("dags:list")).toBeUndefined();
    expect(getQueryCache("dashboard:24h")).toBeUndefined();
    expect(getQueryCache("task-detail:11")).toEqual({ id: 11 });
    expect(getQueryCache("variables:list")).toEqual([{ id: 1 }]);

    // Mutating variables invalidates only variables + audit.
    invalidateQueryCacheForMutation("/variables/1", "PATCH");
    expect(getQueryCache("variables:list")).toBeUndefined();
    expect(getQueryCache("task-detail:11")).toEqual({ id: 11 });
  });
});
