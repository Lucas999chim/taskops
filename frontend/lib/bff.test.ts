import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  UpstreamTimeoutError,
  backendBase,
  clearedSessionCookieOptions,
  clientIp,
  forwardedBrowserHeaders,
  isPublicBffRequest,
  isSameOrigin,
  isSecureRequest,
  isStateChanging,
  sessionMaxAgeSeconds,
  sessionCookieOptions,
  upstreamErrorResponse,
  upstreamFetch,
  upstreamTimeoutMs,
} from "./bff";

const mockCookieGet = vi.fn();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: mockCookieGet }),
}));

const originalBase = process.env.API_BASE_URL;
const originalPublicBase = process.env.NEXT_PUBLIC_API_BASE_URL;
const originalTtl = process.env.SESSION_ABSOLUTE_TTL_HOURS;
const originalUpstreamTimeout = process.env.BFF_UPSTREAM_TIMEOUT_MS;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockCookieGet.mockReset();
  if (originalBase === undefined) delete process.env.API_BASE_URL;
  else process.env.API_BASE_URL = originalBase;
  if (originalPublicBase === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL;
  else process.env.NEXT_PUBLIC_API_BASE_URL = originalPublicBase;
  if (originalTtl === undefined) delete process.env.SESSION_ABSOLUTE_TTL_HOURS;
  else process.env.SESSION_ABSOLUTE_TTL_HOURS = originalTtl;
  if (originalUpstreamTimeout === undefined) delete process.env.BFF_UPSTREAM_TIMEOUT_MS;
  else process.env.BFF_UPSTREAM_TIMEOUT_MS = originalUpstreamTimeout;
});

function request(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers });
}

describe("BFF request guards", () => {
  it("allows a same-origin browser request and rejects a cross-origin one", () => {
    expect(
      isSameOrigin(
        request("http://frontend.local/api/dags", {
          host: "frontend.local",
          origin: "http://frontend.local",
        }),
      ),
    ).toBe(true);
    expect(
      isSameOrigin(
        request("http://frontend.local/api/dags", {
          host: "frontend.local",
          origin: "https://evil.example",
        }),
      ),
    ).toBe(false);
  });

  it("uses forwarded host and protocol behind a reverse proxy", () => {
    const proxied = request("http://frontend:43123/api/dags", {
      host: "frontend:43123",
      "x-forwarded-host": "orchestrator.example.com",
      "x-forwarded-proto": "https",
      origin: "https://orchestrator.example.com",
    });
    expect(isSameOrigin(proxied)).toBe(true);
    expect(isSecureRequest(proxied)).toBe(true);
  });

  it("exposes only GET/HEAD /api/system/env and /api/system/brand-icon as public BFF routes", () => {
    expect(isPublicBffRequest("GET", "/api/system/env")).toBe(true);
    expect(isPublicBffRequest("HEAD", "/api/system/env")).toBe(true);
    expect(isPublicBffRequest("GET", "/api/system/brand-icon")).toBe(true);
    expect(isPublicBffRequest("HEAD", "/api/system/brand-icon")).toBe(true);
    expect(isPublicBffRequest("POST", "/api/system/env")).toBe(false);
    expect(isPublicBffRequest("POST", "/api/system/brand-icon")).toBe(false);
    expect(isPublicBffRequest("PUT", "/api/system/brand-icon")).toBe(false);
    expect(isPublicBffRequest("DELETE", "/api/system/brand-icon")).toBe(false);
    expect(isPublicBffRequest("GET", "/api/system/env/extra")).toBe(false);
    expect(isPublicBffRequest("GET", "/api/system/brand-icon/extra")).toBe(false);
    expect(isPublicBffRequest("GET", "/api/system/env/../dags")).toBe(false);
    expect(isPublicBffRequest("GET", "/api/system")).toBe(false);
    expect(isPublicBffRequest("GET", "/api/dags")).toBe(false);
    expect(isPublicBffRequest("GET", "/api/auth/me")).toBe(false);
  });

  it("allows requests without an Origin header but marks only unsafe methods", () => {
    expect(isSameOrigin(request("http://frontend.local/api/dags"))).toBe(true);
    expect(isStateChanging("POST")).toBe(true);
    expect(isStateChanging("DELETE")).toBe(true);
    expect(isStateChanging("GET")).toBe(false);
    expect(isStateChanging("HEAD")).toBe(false);
  });
});

describe("session cookie attributes", () => {
  it("is HttpOnly, Lax and path-scoped; Secure follows the request protocol", () => {
    const plain = sessionCookieOptions(request("http://frontend.local/login"));
    expect(plain).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/", secure: false });

    const secure = sessionCookieOptions(
      request("http://frontend:43123/login", { "x-forwarded-proto": "https" }),
    );
    expect(secure.secure).toBe(true);
    expect(secure.httpOnly).toBe(true);
  });

  it("expires the cookie on logout", () => {
    const cleared = clearedSessionCookieOptions(request("http://frontend.local/logout"));
    expect(cleared.maxAge).toBe(0);
    expect(cleared.expires.getTime()).toBe(0);
    expect(cleared.httpOnly).toBe(true);
  });

  it("mirrors the 12-hour backend session TTL", () => {
    delete process.env.SESSION_ABSOLUTE_TTL_HOURS;
    expect(sessionMaxAgeSeconds()).toBe(12 * 60 * 60);
    expect(
      sessionCookieOptions(request("http://frontend.local/login")).maxAge,
    ).toBe(12 * 60 * 60);

    process.env.SESSION_ABSOLUTE_TTL_HOURS = "2";
    expect(sessionMaxAgeSeconds()).toBe(2 * 60 * 60);
  });
});

describe("HTTPS reverse-proxy cookie verification", () => {
  it("keeps login and logout cookies non-Secure over plain HTTP", () => {
    const login = request("http://frontend.local/api/auth/login");
    expect(isSecureRequest(login)).toBe(false);
    expect(sessionCookieOptions(login)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
    });

    const logout = request("http://frontend.local/api/auth/logout");
    expect(isSecureRequest(logout)).toBe(false);
    expect(clearedSessionCookieOptions(logout)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      maxAge: 0,
    });
  });

  it("marks login and logout cookies Secure when X-Forwarded-Proto is https", () => {
    const login = request("http://frontend:43123/api/auth/login", {
      "x-forwarded-proto": "https",
    });
    expect(isSecureRequest(login)).toBe(true);
    expect(sessionCookieOptions(login)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
    });

    const logout = request("http://frontend:43123/api/auth/logout", {
      "x-forwarded-proto": "https",
    });
    const cleared = clearedSessionCookieOptions(logout);
    expect(cleared).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      path: "/",
      maxAge: 0,
    });
    expect(cleared.expires.getTime()).toBe(0);
  });

  it("uses the first hop of a multi-hop X-Forwarded-Proto header", () => {
    const login = request("http://frontend:43123/api/auth/login", {
      "x-forwarded-proto": "https, http",
    });
    expect(isSecureRequest(login)).toBe(true);
    expect(sessionCookieOptions(login)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
    });

    const logout = request("http://frontend:43123/api/auth/logout", {
      "x-forwarded-proto": "https, http",
    });
    const cleared = clearedSessionCookieOptions(logout);
    expect(cleared).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
      maxAge: 0,
    });
    expect(cleared.expires.getTime()).toBe(0);

    const plainFirstHop = request("http://frontend:43123/api/auth/login", {
      "x-forwarded-proto": "http, https",
    });
    expect(isSecureRequest(plainFirstHop)).toBe(false);
    expect(sessionCookieOptions(plainFirstHop).secure).toBe(false);
  });
});

describe("client address forwarding", () => {
  it("prefers the proxy-set X-Real-IP over a client-supplied forwarding chain", () => {
    const req = request("http://frontend.local/api/auth/login", {
      "x-real-ip": "203.0.113.7",
      "x-forwarded-for": "198.51.100.1, 203.0.113.7",
    });
    expect(clientIp(req)).toBe("203.0.113.7");
  });

  it("falls back to the last forwarding hop when the proxy sets no X-Real-IP", () => {
    const req = request("http://frontend.local/api/auth/login", {
      "x-forwarded-for": "198.51.100.1, 192.0.2.9",
    });
    expect(clientIp(req)).toBe("192.0.2.9");
  });

  it("reports unknown when neither header is present", () => {
    expect(clientIp(request("http://frontend.local/api/auth/login"))).toBe("unknown");
  });
});

describe("browser header forwarding", () => {
  it("forwards the design lease but never cookies or client authorization", () => {
    const headers = forwardedBrowserHeaders(
      request("http://frontend.local/api/dags/1/design-lock", {
        accept: "application/json",
        "content-type": "application/json",
        "x-design-lease": "lease-key",
        cookie: "session=stolen",
        authorization: "Bearer client-token",
      }),
    );
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-design-lease")).toBe("lease-key");
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("authorization")).toBeNull();
  });
});

describe("backend target", () => {
  it("prefers API_BASE_URL and strips trailing slashes", () => {
    process.env.API_BASE_URL = "http://api:8765/";
    expect(backendBase()).toBe("http://api:8765");
  });

  it("falls back to NEXT_PUBLIC_API_BASE_URL and then localhost", () => {
    delete process.env.API_BASE_URL;
    process.env.NEXT_PUBLIC_API_BASE_URL = "http://backend.local:9000/";
    expect(backendBase()).toBe("http://backend.local:9000");
    delete process.env.NEXT_PUBLIC_API_BASE_URL;
    expect(backendBase()).toBe("http://127.0.0.1:8765");
  });
});

describe("upstream timeout and error handling", () => {
  it("falls back safely when BFF_UPSTREAM_TIMEOUT_MS is missing or invalid", () => {
    delete process.env.BFF_UPSTREAM_TIMEOUT_MS;
    expect(upstreamTimeoutMs()).toBe(DEFAULT_UPSTREAM_TIMEOUT_MS);
    expect(upstreamTimeoutMs(15_000)).toBe(15_000);

    for (const invalid of ["", "   ", "0", "0.4", "0.49", "0.99", "-100", "abc", "Infinity", "NaN"]) {
      process.env.BFF_UPSTREAM_TIMEOUT_MS = invalid;
      expect(upstreamTimeoutMs()).toBe(DEFAULT_UPSTREAM_TIMEOUT_MS);
      expect(upstreamTimeoutMs(15_000)).toBe(15_000);
    }

    process.env.BFF_UPSTREAM_TIMEOUT_MS = "1";
    expect(upstreamTimeoutMs()).toBe(1);
    expect(upstreamTimeoutMs(15_000)).toBe(1);

    process.env.BFF_UPSTREAM_TIMEOUT_MS = "1234.6";
    expect(upstreamTimeoutMs()).toBe(1235);
    expect(upstreamTimeoutMs(15_000)).toBe(1235);
  });

  it("throws UpstreamTimeoutError on header timeout and maps it to 504 no-store JSON", async () => {
    vi.useFakeTimers();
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

    const pending = upstreamFetch("http://api:8765/slow", {}, { timeoutMs: 50 });
    const assertion = expect(pending).rejects.toBeInstanceOf(UpstreamTimeoutError);
    await vi.advanceTimersByTimeAsync(50);
    await assertion;

    const response = upstreamErrorResponse(new UpstreamTimeoutError(50));
    expect(response.status).toBe(504);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(await response.json()).toEqual({ detail: "Upstream API request timed out" });
  });

  it("maps network errors to 502 no-store JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );

    await expect(upstreamFetch("http://api:8765/down")).rejects.toThrow("fetch failed");

    const response = upstreamErrorResponse(new TypeError("fetch failed"));
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(await response.json()).toEqual({ detail: "Upstream API unavailable" });
  });

  it("clears the timer once headers arrive so streaming downloads are not aborted", async () => {
    vi.useFakeTimers();
    let aborted = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Response(body, { status: 200 });
      }),
    );

    const response = await upstreamFetch(
      "http://api:8765/runs/1/artifacts/large.zip",
      {},
      { timeoutMs: 25 },
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(aborted).toBe(false);

    const reader = response.body!.getReader();
    streamController!.enqueue(new Uint8Array([1, 2, 3]));
    streamController!.close();
    const chunk = await reader.read();
    expect(Array.from(chunk.value!)).toEqual([1, 2, 3]);
    expect(aborted).toBe(false);
  });

  it("propagates caller aborts without misreporting them as upstream timeouts", async () => {
    const caller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("caller cancelled", "AbortError"));
          });
        }),
      ),
    );

    const pending = upstreamFetch(
      "http://api:8765/cancelled",
      {},
      { timeoutMs: 5_000, signal: caller.signal },
    );
    caller.abort();
    await expect(pending).rejects.toSatisfy(
      (err: unknown) => !(err instanceof UpstreamTimeoutError),
    );
  });

  it("keeps auth/logout clearing the cookie with 204 when upstream times out", async () => {
    vi.useFakeTimers();
    process.env.BFF_UPSTREAM_TIMEOUT_MS = "20";
    mockCookieGet.mockReturnValue({ value: "tok-123" });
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

    const { POST } = await import("@/app/api/auth/logout/route");
    const pending = POST(request("http://frontend.local/api/auth/logout"));
    await vi.advanceTimersByTimeAsync(25);
    const response = await pending;

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toContain("session=");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
