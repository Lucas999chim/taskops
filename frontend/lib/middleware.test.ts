import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { middleware } from "@/middleware";

function makeRequest(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(`http://localhost:43123${path}`), { headers });
}

function redirectLocation(response: Response): string | null {
  return response.headers.get("location");
}

function isPassThrough(response: Response): boolean {
  return response.headers.get("x-middleware-next") === "1";
}

describe("auth middleware", () => {
  it("redirects anonymous document navigations to /login without the query", () => {
    const response = middleware(
      makeRequest("/connections?tab=hosts", { accept: "text/html" }),
    );
    expect(response.status).toBe(307);
    expect(redirectLocation(response)).toBe("http://localhost:43123/login");
  });

  it("lets anonymous client router fetches through instead of redirecting an RSC request", () => {
    // Next 16 strips next-router-prefetch, rsc, and the segment prefetch
    // header before middleware, leaving next-url as the only router signal.
    // Redirecting here made the router follow the redirect with /login?_rsc=...
    // and log a 404 console error while logging out.
    const response = middleware(
      makeRequest("/connections?_rsc=abc123", {
        "next-url": "/",
        "sec-fetch-dest": "empty",
      }),
    );
    expect(response.status).toBe(200);
    expect(isPassThrough(response)).toBe(true);
    expect(redirectLocation(response)).toBeNull();
  });

  it("also lets the legacy prefetch header through when it is visible", () => {
    const response = middleware(
      makeRequest("/admin?_rsc=abc123", {
        "next-router-prefetch": "1",
        rsc: "1",
      }),
    );
    expect(response.status).toBe(200);
    expect(isPassThrough(response)).toBe(true);
  });

  it("keeps /login and /api-docs public for anonymous readers", () => {
    expect(isPassThrough(middleware(makeRequest("/login")))).toBe(true);
    expect(isPassThrough(middleware(makeRequest("/api-docs")))).toBe(true);
    expect(isPassThrough(middleware(makeRequest("/api-docs/schema")))).toBe(true);
  });

  it("redirects signed-in readers away from /login to the dashboard", () => {
    const response = middleware(
      makeRequest("/login", {
        cookie: "session=test-session-token",
        accept: "text/html",
      }),
    );
    expect(response.status).toBe(307);
    expect(redirectLocation(response)).toBe("http://localhost:43123/");
  });

  it("passes signed-in readers and their router fetches through", () => {
    const headers = { cookie: "session=test-session-token" };
    expect(isPassThrough(middleware(makeRequest("/connections", headers)))).toBe(
      true,
    );
    expect(
      isPassThrough(
        middleware(
          makeRequest("/connections?_rsc=abc123", {
            ...headers,
            "next-url": "/",
          }),
        ),
      ),
    ).toBe(true);
  });
});
