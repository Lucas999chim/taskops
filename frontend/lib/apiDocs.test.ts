import { describe, expect, it } from "vitest";

import {
  countOperations,
  docsServerUrl,
  isIntegrationOperation,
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
  it("accepts exactly the eight public operations", () => {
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

describe("docsServerUrl", () => {
  it("routes the public subset through the whitelisted docs bridge", () => {
    expect(docsServerUrl("integration")).toBe("/api/docs");
  });

  it("routes admin schemas through the authenticated BFF", () => {
    expect(docsServerUrl("full")).toBe("/api");
  });
});

describe("countOperations", () => {
  it("counts operations instead of paths", () => {
    const spec = {
      paths: {
        "/auth/token": { post: {} },
        "/dags/{dag_id}": { get: {}, parameters: [] },
      },
    };
    expect(countOperations(spec)).toBe(2);
    expect(countOperations(null)).toBe(0);
  });
});
