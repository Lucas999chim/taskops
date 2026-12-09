export const INTEGRATION_OPERATION_COUNT = 8;

export type DocsScope = "full" | "integration";

const INTEGRATION_OPERATIONS: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/auth\/token$/ },
  { method: "GET", path: /^\/auth\/permissions$/ },
  { method: "GET", path: /^\/dags\/[^/]+\/versions$/ },
  { method: "GET", path: /^\/dags\/[^/]+\/input-schema$/ },
  { method: "POST", path: /^\/dags\/[^/]+\/trigger$/ },
  { method: "GET", path: /^\/runs\/[^/]+$/ },
  { method: "POST", path: /^\/runs\/[^/]+\/cancel$/ },
  { method: "GET", path: /^\/runs\/[^/]+\/attempts\/[^/]+\/log$/ },
];

/** True for the eight operations published in the Integration schema. */
export function isIntegrationOperation(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return INTEGRATION_OPERATIONS.some(
    (operation) => operation.method === upper && operation.path.test(path),
  );
}

/**
 * Try-it-out requests run through the Next.js BFF.
 *
 * The public subset uses the whitelisted /api/docs bridge so an anonymous
 * reader can exchange credentials for a token. Admin schemas call the regular
 * session-authenticated /api BFF.
 */
export function docsServerUrl(scope: DocsScope): string {
  return scope === "full" ? "/api" : "/api/docs";
}

const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

export function countOperations(spec: unknown): number {
  if (!spec || typeof spec !== "object") return 0;
  const paths = (spec as { paths?: unknown }).paths;
  if (!paths || typeof paths !== "object") return 0;
  let total = 0;
  for (const item of Object.values(paths)) {
    if (!item || typeof item !== "object") continue;
    for (const method of Object.keys(item)) {
      if (HTTP_METHODS.has(method.toLowerCase())) total += 1;
    }
  }
  return total;
}
