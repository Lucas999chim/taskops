import { afterEach, describe, expect, it } from "vitest";

import {
  backendBase,
  clearedSessionCookieOptions,
  isSameOrigin,
  isSecureRequest,
  isStateChanging,
  sessionCookieOptions,
} from "./bff";

const originalBase = process.env.API_BASE_URL;
const originalPublicBase = process.env.NEXT_PUBLIC_API_BASE_URL;

afterEach(() => {
  if (originalBase === undefined) delete process.env.API_BASE_URL;
  else process.env.API_BASE_URL = originalBase;
  if (originalPublicBase === undefined) delete process.env.NEXT_PUBLIC_API_BASE_URL;
  else process.env.NEXT_PUBLIC_API_BASE_URL = originalPublicBase;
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
    expect(cleared.httpOnly).toBe(true);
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
