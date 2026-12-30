import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_QUERY_TTL_MS,
  MAX_CACHE_APPROX_BYTES,
  MAX_TASK_DETAIL_ENTRIES,
  clearQueryCache,
  evictQueryCache,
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

  it("evicts exact keys without touching prefix-adjacent task IDs", () => {
    setQueryCacheOwner("alice");
    setQueryCache("task-detail:1", { id: 1 });
    setQueryCache("task-detail:10", { id: 10 });
    setQueryCache("task-schedule:1", { enabled: true });
    setQueryCache("task-schedule:10", { enabled: false });

    evictQueryCache("task-detail:1");
    evictQueryCache("task-schedule:1");

    expect(getQueryCache("task-detail:1")).toBeUndefined();
    expect(getQueryCache("task-schedule:1")).toBeUndefined();
    expect(getQueryCache("task-detail:10")).toEqual({ id: 10 });
    expect(getQueryCache("task-schedule:10")).toEqual({ enabled: false });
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

  it("does not evict task 10 when mutating task 1", () => {
    setQueryCacheOwner("alice");
    setQueryCache("task-detail:1", { id: 1 });
    setQueryCache("task-detail:10", { id: 10 });
    setQueryCache("task-schedule:1", { enabled: true });
    setQueryCache("task-schedule:10", { enabled: false });
    setQueryCache("task-versions:1", { options: [{ id: 1 }] });
    setQueryCache("task-versions:10", { options: [{ id: 10 }] });
    setQueryCache("task-runs:1:p=1", { items: [{ id: 1 }], total: 1 });
    setQueryCache("task-runs:10:p=1", { items: [{ id: 10 }], total: 1 });
    setQueryCache("task-schema:1:100", [{ name: "a" }]);
    setQueryCache("task-schema:10:200", [{ name: "b" }]);

    invalidateQueryCacheForMutation("/dags/1", "PATCH");

    expect(getQueryCache("task-detail:1")).toBeUndefined();
    expect(getQueryCache("task-schedule:1")).toBeUndefined();
    expect(getQueryCache("task-versions:1")).toBeUndefined();
    expect(getQueryCache("task-runs:1:p=1")).toBeUndefined();
    expect(getQueryCache("task-schema:1:100")).toBeUndefined();

    expect(getQueryCache("task-detail:10")).toEqual({ id: 10 });
    expect(getQueryCache("task-schedule:10")).toEqual({ enabled: false });
    expect(getQueryCache("task-versions:10")).toEqual({ options: [{ id: 10 }] });
    expect(getQueryCache("task-runs:10:p=1")).toEqual({ items: [{ id: 10 }], total: 1 });
    expect(getQueryCache("task-schema:10:200")).toEqual([{ name: "b" }]);
  });

  it("adopts cold-start owner=null writes on first owner confirmation and blocks adoption after clear", async () => {
    vi.resetModules();
    const freshCache = await import("@/lib/queryCache");
    const freshSession = await import("@/lib/session");
    freshSession.endSessionEnd();

    // Cold start before /auth/me resolves: owner is null, epoch is 0.
    const coldEpoch = freshCache.getQueryCacheEpoch();
    expect(freshCache.getQueryCacheOwner()).toBeNull();
    expect(freshCache.setQueryCache("dashboard:24h", { kpis: { total: 7 } }, { epoch: coldEpoch })).toBe(true);
    expect(freshCache.getQueryCache("dashboard:24h")).toEqual({ kpis: { total: 7 } });

    // First owner confirmation binds the same-epoch entry to alice without evicting it.
    freshCache.setQueryCacheOwner("alice");
    expect(freshCache.getQueryCacheOwner()).toBe("alice");
    expect(freshCache.getQueryCache("dashboard:24h")).toEqual({ kpis: { total: 7 } });
    expect(freshCache.getQueryCacheStats().owner).toBe("alice");

    // Switching from alice to bob wipes alice's data completely.
    freshCache.setQueryCacheOwner("bob");
    expect(freshCache.getQueryCache("dashboard:24h")).toBeUndefined();
    expect(freshCache.getQueryCacheStats().entries).toBe(0);

    // Logout/clear disables unowned bootstrap adoption and bumps epoch.
    const bobEpoch = freshCache.getQueryCacheEpoch();
    freshCache.setQueryCache("dags:list", [{ id: 10 }], { epoch: bobEpoch });
    freshCache.clearQueryCache();
    expect(freshCache.getQueryCache("dags:list")).toBeUndefined();
    expect(freshCache.setQueryCache("dags:list", [{ id: 99 }], { epoch: bobEpoch })).toBe(false);
    // Even an un-epoched write while owner is null after clear must be rejected.
    expect(freshCache.setQueryCache("dashboard:24h", { kpis: { total: 999 } })).toBe(false);
    expect(freshCache.getQueryCache("dashboard:24h")).toBeUndefined();

    // Once a new owner is confirmed post-clear, reads/writes resume cleanly with zero leak.
    freshCache.setQueryCacheOwner("charlie");
    expect(freshCache.getQueryCache("dags:list")).toBeUndefined();
    expect(freshCache.getQueryCache("dashboard:24h")).toBeUndefined();
    expect(freshCache.setQueryCache("dashboard:24h", { kpis: { total: 1 } })).toBe(true);
    expect(freshCache.getQueryCache("dashboard:24h")).toEqual({ kpis: { total: 1 } });
  });

  it("evicts cache entries when distinct unicode account names are observed", async () => {
    vi.resetModules();
    const freshCache = await import("@/lib/queryCache");
    const freshSession = await import("@/lib/session");
    freshSession.endSessionEnd();
    freshCache.setQueryCacheOwner("用户-qa");
    expect(freshCache.setQueryCache("dags:list", { who: "用户-qa" })).toBe(true);

    expect(freshCache.observeQueryCacheResponseUser("用户-qa")).toBe(true);
    expect(freshCache.getQueryCache("dags:list")).toEqual({ who: "用户-qa" });

    expect(freshCache.observeQueryCacheResponseUser("用户-qb")).toBe(false);
    expect(freshCache.getQueryCache("dags:list")).toBeUndefined();
    expect(freshCache.getQueryCacheStats().entries).toBe(0);
  });

  it("rejects a response from another account and clears the active owner cache", async () => {
    vi.resetModules();
    const freshCache = await import("@/lib/queryCache");
    const freshSession = await import("@/lib/session");
    freshSession.endSessionEnd();
    freshCache.setQueryCacheOwner("alice");
    expect(freshCache.setQueryCache("task-detail:1", { secret: "alice" })).toBe(true);
    expect(freshCache.observeQueryCacheResponseUser("bob")).toBe(false);
    expect(freshCache.getQueryCache("task-detail:1")).toBeUndefined();
    expect(freshCache.getQueryCacheStats().entries).toBe(0);
    expect(
      freshCache.setQueryCache("task-detail:2", { secret: "bob" }, { responseUser: "bob" }),
    ).toBe(false);
    expect(freshCache.getQueryCache("task-detail:2")).toBeUndefined();
  });

  it("clears earlier cold-start entries when response users conflict", async () => {
    vi.resetModules();
    const freshCache = await import("@/lib/queryCache");
    const freshSession = await import("@/lib/session");
    freshSession.endSessionEnd();
    const aliceEpoch = freshCache.getQueryCacheEpoch();
    expect(
      freshCache.setQueryCache(
        "dashboard:24h",
        { secret: "alice" },
        { epoch: aliceEpoch, responseUser: "alice" },
      ),
    ).toBe(true);
    expect(freshCache.getQueryCache("dashboard:24h")).toEqual({ secret: "alice" });

    // A different account arriving during bootstrap wipes the earlier entries
    // and invalidates the conflicting response's stale-epoch write.
    expect(
      freshCache.setQueryCache(
        "runs:list",
        { secret: "bob" },
        { epoch: aliceEpoch, responseUser: "bob" },
      ),
    ).toBe(false);
    expect(freshCache.getQueryCache("dashboard:24h")).toBeUndefined();
    expect(freshCache.getQueryCache("runs:list")).toBeUndefined();
    expect(freshCache.getQueryCacheStats().entries).toBe(0);

    const bobEpoch = freshCache.getQueryCacheEpoch();
    expect(bobEpoch).not.toBe(aliceEpoch);
    expect(
      freshCache.setQueryCache(
        "runs:list",
        { secret: "bob" },
        { epoch: bobEpoch, responseUser: "bob" },
      ),
    ).toBe(true);
    freshCache.setQueryCacheOwner("bob");
    expect(freshCache.getQueryCache("runs:list")).toEqual({ secret: "bob" });
  });

  it("blocks pre-clear owner=null writes when a 401/clear occurs during cold start", async () => {
    vi.resetModules();
    const freshCache = await import("@/lib/queryCache");
    const freshSession = await import("@/lib/session");
    freshSession.endSessionEnd();

    const coldEpoch = freshCache.getQueryCacheEpoch();
    expect(freshCache.setQueryCache("dashboard:24h", { secret: "alice" }, { epoch: coldEpoch })).toBe(true);

    // Cold-start 401 clears cache and permanently disables null-owner adoption on this tab.
    freshCache.invalidateQueryCacheForStatus("dashboard:24h", 401);
    expect(freshCache.getQueryCache("dashboard:24h")).toBeUndefined();
    expect(freshCache.setQueryCache("dashboard:24h", { secret: "alice-late" }, { epoch: coldEpoch })).toBe(false);
    expect(freshCache.setQueryCache("dashboard:24h", { secret: "unowned-post-clear" })).toBe(false);

    freshCache.setQueryCacheOwner("bob");
    expect(freshCache.getQueryCache("dashboard:24h")).toBeUndefined();
    expect(freshCache.getQueryCacheStats().entries).toBe(0);
  });
});
