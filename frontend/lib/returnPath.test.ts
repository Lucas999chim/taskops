import { describe, expect, it } from "vitest";

import {
  apiDocsHref,
  referrerReturnPath,
  resolveApiDocsReturnPath,
  safeReturnPath,
} from "@/lib/returnPath";

describe("safeReturnPath", () => {
  it("accepts internal TaskOps paths with query and hash", () => {
    expect(safeReturnPath("/")).toBe("/");
    expect(safeReturnPath("/admin?tab=api-docs")).toBe("/admin?tab=api-docs");
    expect(safeReturnPath("/tasks/12/design?v=3#node")).toBe("/tasks/12/design?v=3#node");
  });

  it("rejects open redirects, schemes, backslashes, and blocked routes", () => {
    for (const bad of [
      "",
      "   ",
      "https://evil.com",
      "http://evil.com/admin",
      "//evil.com",
      "///evil.com",
      "javascript:alert(1)",
      "\\\\evil.com",
      "/\\evil.com",
      "/admin\nLocation: https://evil.com",
      "/api-docs",
      "/api-docs?from=/admin",
      "/login",
      "/login?next=/admin",
      "/api/users",
    ]) {
      expect(safeReturnPath(bad), `expected null for ${JSON.stringify(bad)}`).toBeNull();
    }
  });
});

describe("apiDocsHref & resolveApiDocsReturnPath", () => {
  it("encodes valid non-root return paths into ?from=", () => {
    expect(apiDocsHref("/")).toBe("/api-docs");
    expect(apiDocsHref("/admin?tab=api-docs")).toBe(
      "/api-docs?from=%2Fadmin%3Ftab%3Dapi-docs",
    );
    expect(apiDocsHref("https://evil.com")).toBe("/api-docs");
  });

  it("prefers a valid ?from= query param and falls back straight to / on invalid ?from=", () => {
    expect(
      resolveApiDocsReturnPath({
        search: "?from=%2Fadmin%3Ftab%3Dapi-docs",
        stored: "/tasks",
        referrer: "http://localhost:43123/runs",
        origin: "http://localhost:43123",
      }),
    ).toBe("/admin?tab=api-docs");

    // Crafted external ?from= must NOT fall back to stored or referrer.
    expect(
      resolveApiDocsReturnPath({
        search: "?from=https%3A%2F%2Fevil.com",
        stored: "/admin?tab=api-docs",
        referrer: "http://localhost:43123/runs",
        origin: "http://localhost:43123",
      }),
    ).toBe("/");

    expect(
      resolveApiDocsReturnPath({
        search: "?from=%2F%2Fevil.com",
        stored: "/admin?tab=api-docs",
        origin: "http://localhost:43123",
      }),
    ).toBe("/");
  });

  it("uses stored path then same-origin referrer when ?from= is omitted", () => {
    expect(
      resolveApiDocsReturnPath({
        search: "",
        stored: "/connections?tab=hosts",
        referrer: "http://localhost:43123/runs",
        origin: "http://localhost:43123",
      }),
    ).toBe("/connections?tab=hosts");

    expect(
      resolveApiDocsReturnPath({
        search: "",
        stored: null,
        referrer: "http://localhost:43123/tasks/5",
        origin: "http://localhost:43123",
      }),
    ).toBe("/tasks/5");

    expect(
      referrerReturnPath("https://evil.com/tasks/5", "http://localhost:43123"),
    ).toBeNull();
  });
});
