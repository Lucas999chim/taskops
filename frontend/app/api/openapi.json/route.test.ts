import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_AUTH_PROBE_TIMEOUT_MS } from "@/lib/bff";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

const originalTimeout = process.env.BFF_UPSTREAM_TIMEOUT_MS;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalTimeout === undefined) delete process.env.BFF_UPSTREAM_TIMEOUT_MS;
  else process.env.BFF_UPSTREAM_TIMEOUT_MS = originalTimeout;
});

describe("/api/openapi.json timeout alignment", () => {
  it("uses DEFAULT_AUTH_PROBE_TIMEOUT_MS (15s) by default", async () => {
    vi.useFakeTimers();
    delete process.env.BFF_UPSTREAM_TIMEOUT_MS;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
      ),
    );

    const { GET } = await import("./route");
    let settled = false;
    const pending = GET(new Request("http://frontend.local/api/openapi.json")).then((res) => {
      settled = true;
      return res;
    });

    await vi.advanceTimersByTimeAsync(DEFAULT_AUTH_PROBE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response.status).toBe(504);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("respects BFF_UPSTREAM_TIMEOUT_MS override", async () => {
    vi.useFakeTimers();
    process.env.BFF_UPSTREAM_TIMEOUT_MS = "30";
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
      ),
    );

    const { GET } = await import("./route");
    const pending = GET(new Request("http://frontend.local/api/openapi.json"));
    await vi.advanceTimersByTimeAsync(35);
    const response = await pending;
    expect(response.status).toBe(504);
  });
});
