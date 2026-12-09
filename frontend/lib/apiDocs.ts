export const INTEGRATION_OPERATION_COUNT = 8;

export type DocsScope = "full" | "integration";

export type DocsOperation = { method: string; path: string };

/** The documented Integration surface, used when no selection exists. */
export const DEFAULT_INTEGRATION_OPERATIONS: ReadonlyArray<DocsOperation> = [
  { method: "POST", path: "/auth/token" },
  { method: "GET", path: "/auth/permissions" },
  { method: "GET", path: "/dags/{dag_id}/versions" },
  { method: "GET", path: "/dags/{dag_id}/input-schema" },
  { method: "POST", path: "/dags/{dag_id}/trigger" },
  { method: "GET", path: "/runs/{run_id}" },
  { method: "POST", path: "/runs/{run_id}/cancel" },
  { method: "GET", path: "/runs/{run_id}/attempts/{attempt_id}/log" },
];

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

function normalisePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Reject dot segments and encoded separators before building a backend URL. */
export function isSafePathSegments(path: string[]): boolean {
  return (
    path.length > 0 &&
    path.every(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        segment !== ".." &&
        !/[/\\]/.test(segment),
    )
  );
}

function templateMatches(template: string, concrete: string): boolean {
  const templateParts = normalisePath(template).split("/");
  const concreteParts = normalisePath(concrete).split("/");
  if (templateParts.length !== concreteParts.length) return false;
  return templateParts.every((part, index) => {
    if (part.startsWith("{") && part.endsWith("}")) {
      return concreteParts[index] !== undefined && concreteParts[index] !== "";
    }
    return part === concreteParts[index];
  });
}

/** Every HTTP operation present in an OpenAPI document. */
export function operationsFromSpec(spec: unknown): DocsOperation[] {
  if (!spec || typeof spec !== "object") return [];
  const paths = (spec as { paths?: unknown }).paths;
  if (!paths || typeof paths !== "object") return [];
  const operations: DocsOperation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    for (const method of Object.keys(item)) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue;
      operations.push({ method: method.toUpperCase(), path });
    }
  }
  return operations;
}

/** True when the concrete call matches an operation published in the schema. */
export function isPublishedOperation(
  method: string,
  path: string,
  spec: unknown,
): boolean {
  const upper = method.toUpperCase();
  return operationsFromSpec(spec).some(
    (operation) =>
      operation.method === upper && templateMatches(operation.path, path),
  );
}

/** True for the eight default Integration operations. */
export function isIntegrationOperation(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return DEFAULT_INTEGRATION_OPERATIONS.some(
    (operation) =>
      operation.method === upper && templateMatches(operation.path, path),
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

export function countOperations(spec: unknown): number {
  return operationsFromSpec(spec).length;
}
