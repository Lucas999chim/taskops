import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "./route";

const originalTimeout = process.env.BFF_UPSTREAM_TIMEOUT_MS;
const originalBase = process.env.API_BASE_URL;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalTimeout === undefined) delete process.env.BFF_UPSTREAM_TIMEOUT_MS;
  else process.env.BFF_UPSTREAM_TIMEOUT_MS = originalTimeout;
  if (originalBase === undefined) delete process.env.API_BASE_URL;
  else process.env.API_BASE_URL = originalBase;
});

function makeRequest(path: string, signal?: AbortSignal): Request {
  return new Request(`http://frontend.local/api/docs/${path}`, { signal });
}

describe("/api/docs/[...path] upstream error classification", () => {
  it("returns 504 with private no-store when /openapi.json times out", async () => {
    vi.useFakeTimers();
    process.env.BFF_UPSTREAM_TIMEOUT_MS = "25";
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

    const pending = GET(makeRequest("dags"), {
      params: Promise.resolve({ path: ["dags"] }),
    });
    await vi.advanceTimersByTimeAsync(30);
    const response = await pending;

    expect(response.status).toBe(504);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(await response.json()).toEqual({ detail: "Upstream API request timed out" });
  });

  it("returns 502 with private no-store when /openapi.json is unreachable or fails with 5xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );

    const unavailable = await GET(makeRequest("dags"), {
      params: Promise.resolve({ path: ["dags"] }),
    });
    expect(unavailable.status).toBe(502);
    expect(unavailable.headers.get("cache-control")).toBe("private, no-store");
    expect(await unavailable.json()).toEqual({ detail: "Upstream API unavailable" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server error", { status: 503 })),
    );
    const badStatus = await GET(makeRequest("dags"), {
      params: Promise.resolve({ path: ["dags"] }),
    });
    expect(badStatus.status).toBe(502);
    expect(badStatus.headers.get("cache-control")).toBe("private, no-store");
  });

  it("returns 404 when /openapi.json genuinely returns 404 or path traversal is attempted", async () => {
    const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const traversal = await GET(makeRequest("dags/../users"), {
      params: Promise.resolve({ path: ["dags", "..", "users"] }),
    });
    expect(traversal.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    const missing = await GET(makeRequest("dags"), {
      params: Promise.resolve({ path: ["dags"] }),
    });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("private, no-store");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("forwards caller abort signal while fetching /openapi.json", async () => {
    const controller = new AbortController();
    let aborted = false;
    let resolveStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          resolveStarted();
          if (init?.signal?.aborted) {
            aborted = true;
            reject(new DOMException("caller aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("caller aborted", "AbortError"));
          });
        }),
      ),
    );

    const pending = GET(makeRequest("dags", controller.signal), {
      params: Promise.resolve({ path: ["dags"] }),
    });
    await started;
    controller.abort();
    const response = await pending;

    expect(aborted).toBe(true);
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
