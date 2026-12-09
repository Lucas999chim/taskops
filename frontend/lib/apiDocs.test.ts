import { describe, expect, it } from "vitest";

import {
  DEFAULT_INTEGRATION_OPERATIONS,
  countOperations,
  docsServerUrl,
  isIntegrationOperation,
  isPublishedOperation,
  isSafePathSegments,
  operationsFromSpec,
} from "./apiDocs";

const INTEGRATION_CALLS: ReadonlyArray<[string, string]> = [
  ["POST", "/auth/token"],
  ["GET", "/auth/permissions"],
  ["GET", "/dags/42/versions"],
  ["GET", "/dags/42/input-schema"],
  ["POST", "/dags/42/trigger"],
  ["GET", "/runs/7"],
  ["POST", "/runs/7/cancel"],
  ["GET", "/runs/7/attempts/3/log"],
];

describe("isIntegrationOperation", () => {
  it("accepts exactly the eight default operations", () => {
    for (const [method, path] of INTEGRATION_CALLS) {
      expect(isIntegrationOperation(method, path)).toBe(true);
      expect(isIntegrationOperation(method.toLowerCase(), path)).toBe(true);
    }
  });

  it("rejects internal paths and mismatched methods", () => {
    expect(isIntegrationOperation("GET", "/service-accounts")).toBe(false);
    expect(isIntegrationOperation("GET", "/dags/42")).toBe(false);
    expect(isIntegrationOperation("GET", "/runs/7/attempts/3/log")).toBe(true);
    expect(isIntegrationOperation("POST", "/runs/7")).toBe(false);
    expect(isIntegrationOperation("DELETE", "/dags/42/versions")).toBe(false);
    expect(isIntegrationOperation("GET", "/auth/token")).toBe(false);
  });
});

describe("isPublishedOperation", () => {
  const spec = {
    paths: {
      "/auth/token": { post: {} },
      "/dags/{dag_id}": { get: {}, parameters: [] },
      "/runs/{run_id}/cancel": { post: {} },
      "/users": { get: {} },
    },
  };

  it("matches an admin-enabled operation in the live schema", () => {
    expect(isPublishedOperation("GET", "/users", spec)).toBe(true);
    expect(isPublishedOperation("GET", "/dags/42", spec)).toBe(true);
    expect(isPublishedOperation("post", "/runs/7/cancel", spec)).toBe(true);
    expect(isPublishedOperation("POST", "/auth/token", spec)).toBe(true);
  });

  it("rejects a path or method that is not in the schema", () => {
    expect(isPublishedOperation("GET", "/service-accounts", spec)).toBe(false);
    expect(isPublishedOperation("GET", "/users/42", spec)).toBe(false);
    expect(isPublishedOperation("POST", "/users", spec)).toBe(false);
    expect(isPublishedOperation("DELETE", "/dags/42", spec)).toBe(false);
    expect(isPublishedOperation("GET", "/users/", spec)).toBe(true);
  });

  it("returns false for a missing or broken schema", () => {
    expect(isPublishedOperation("GET", "/users", null)).toBe(false);
    expect(isPublishedOperation("GET", "/users", { paths: null })).toBe(false);
    expect(isPublishedOperation("GET", "/users", { paths: { "/users": null } })).toBe(false);
  });
});

describe("operationsFromSpec", () => {
  it("counts operations instead of paths and ignores parameters", () => {
    const spec = {
      paths: {
        "/auth/token": { post: {}, parameters: [] },
        "/dags/{dag_id}": { get: {}, patch: {}, parameters: [] },
      },
    };
    expect(operationsFromSpec(spec)).toEqual([
      { method: "POST", path: "/auth/token" },
      { method: "GET", path: "/dags/{dag_id}" },
      { method: "PATCH", path: "/dags/{dag_id}" },
    ]);
    expect(countOperations(spec)).toBe(3);
    expect(countOperations(null)).toBe(0);
  });

  it("keeps the documented default list in sync with the count", () => {
    expect(DEFAULT_INTEGRATION_OPERATIONS).toHaveLength(8);
  });
});

describe("isSafePathSegments", () => {
  it("accepts ordinary path segments", () => {
    expect(isSafePathSegments(["dags", "42", "versions"])).toBe(true);
    expect(isSafePathSegments(["attempts", "3", "log"])).toBe(true);
  });

  it("rejects empty, dot and separator segments", () => {
    expect(isSafePathSegments([])).toBe(false);
    expect(isSafePathSegments(["dags", "", "versions"])).toBe(false);
    expect(isSafePathSegments(["dags", ".", "versions"])).toBe(false);
    expect(isSafePathSegments(["dags", "..", "users"])).toBe(false);
    expect(isSafePathSegments(["dags", "a/b"])).toBe(false);
    expect(isSafePathSegments(["dags", "a\\b"])).toBe(false);
  });
});

describe("docsServerUrl", () => {
  it("routes the public subset through the whitelisted docs bridge", () => {
    expect(docsServerUrl("integration")).toBe("/api/docs");
  });

  it("routes admin schemas through the authenticated BFF", () => {
    expect(docsServerUrl("full")).toBe("/api");
  });
});
