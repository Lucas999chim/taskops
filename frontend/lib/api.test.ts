import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function responseFor(user: string | null): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers["X-TaskOps-User"] = user;
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

describe("apiFetch account isolation", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("feeds X-TaskOps-User into the query cache and clears conflicting bootstrap data", async () => {
    const cache = await import("@/lib/queryCache");
    const session = await import("@/lib/session");
    session.endSessionEnd();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseFor("alice"))
      .mockResolvedValueOnce(responseFor("bob"));
    vi.stubGlobal("fetch", fetchMock);
    const { apiFetch } = await import("@/lib/api");

    const aliceEpoch = cache.getQueryCacheEpoch();
    await apiFetch("/dags");
    expect(
      cache.setQueryCache("dags:list", { who: "alice" }, { epoch: aliceEpoch }),
    ).toBe(true);
    expect(cache.getQueryCache("dags:list")).toEqual({ who: "alice" });

    const staleEpoch = cache.getQueryCacheEpoch();
    await apiFetch("/runs");
    expect(cache.getQueryCache("dags:list")).toBeUndefined();
    expect(cache.getQueryCacheStats().entries).toBe(0);
    expect(
      cache.setQueryCache("runs:list", { who: "bob" }, { epoch: staleEpoch }),
    ).toBe(false);

    const bobEpoch = cache.getQueryCacheEpoch();
    expect(
      cache.setQueryCache("runs:list", { who: "bob" }, { epoch: bobEpoch }),
    ).toBe(true);
    cache.setQueryCacheOwner("bob");
    expect(cache.getQueryCache("runs:list")).toEqual({ who: "bob" });

    fetchMock.mockResolvedValueOnce(responseFor("alice"));
    await apiFetch("/dags");
    expect(cache.getQueryCache("runs:list")).toBeUndefined();
    expect(cache.getQueryCacheStats().entries).toBe(0);
  });

  it("stays compatible with responses that omit X-TaskOps-User", async () => {
    const cache = await import("@/lib/queryCache");
    const session = await import("@/lib/session");
    session.endSessionEnd();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(responseFor(null)));
    const { apiFetch } = await import("@/lib/api");

    const epoch = cache.getQueryCacheEpoch();
    await apiFetch("/dags");
    expect(cache.setQueryCache("dags:list", [{ id: 1 }], { epoch })).toBe(true);
    expect(cache.getQueryCache("dags:list")).toEqual([{ id: 1 }]);
  });

  it("decodes percent-encoded unicode owners and evicts a different account", async () => {
    const cache = await import("@/lib/queryCache");
    const session = await import("@/lib/session");
    session.endSessionEnd();
    cache.setQueryCacheOwner("用户-qa");
    expect(cache.setQueryCache("dags:list", { who: "用户-qa" })).toBe(true);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(responseFor("%E7%94%A8%E6%88%B7-qa"))
      .mockResolvedValueOnce(responseFor("%E7%94%A8%E6%88%B7-qb"));
    vi.stubGlobal("fetch", fetchMock);
    const { apiFetch } = await import("@/lib/api");

    await apiFetch("/dags");
    expect(cache.getQueryCache("dags:list")).toEqual({ who: "用户-qa" });
    expect(cache.getQueryCacheOwner()).toBe("用户-qa");

    await apiFetch("/runs");
    expect(cache.getQueryCache("dags:list")).toBeUndefined();
    expect(cache.getQueryCacheStats().entries).toBe(0);
  });

  it("falls back to the raw header value when percent-encoding is malformed", async () => {
    const cache = await import("@/lib/queryCache");
    const session = await import("@/lib/session");
    session.endSessionEnd();
    cache.setQueryCacheOwner("bad%ZZ");
    expect(cache.setQueryCache("dags:list", { who: "raw" })).toBe(true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(responseFor("bad%ZZ")));
    const { apiFetch, decodeTaskOpsUserHeader } = await import("@/lib/api");

    expect(decodeTaskOpsUserHeader("%E7%94%A8%E6%88%B7-qa")).toBe("用户-qa");
    expect(decodeTaskOpsUserHeader("bad%ZZ")).toBe("bad%ZZ");
    await expect(apiFetch("/dags")).resolves.toMatchObject({ status: 200 });
    expect(cache.getQueryCache("dags:list")).toEqual({ who: "raw" });
  });
});
