import { afterEach, describe, expect, it } from "vitest";

import {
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
} from "./bff";

const originalBase = process.env.API_BASE_URL;
const originalPublicBase = process.env.NEXT_PUBLIC_API_BASE_URL;
const originalTtl = process.env.SESSION_ABSOLUTE_TTL_HOURS;

afterEach(() => {
  if (originalBase === undefined) delete process.env.API_BASE_URL;
  else process.env.API_BASE_URL = originalBase;
  if (originalPublicBase === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL;
  else process.env.NEXT_PUBLIC_API_BASE_URL = originalPublicBase;
  if (originalTtl === undefined) delete process.env.SESSION_ABSOLUTE_TTL_HOURS;
  else process.env.SESSION_ABSOLUTE_TTL_HOURS = originalTtl;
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
