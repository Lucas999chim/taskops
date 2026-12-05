"use client";

import { useEffect, useState } from "react";

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";

type ParameterRow = {
  name: string;
  where: string;
};

type OperationRow = {
  method: string;
  path: string;
  summary: string;
  parameters: ParameterRow[];
};

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; operations: OperationRow[] };

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

export function IntegrationApiReference() {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${apiBase}/openapi.json`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("unavailable");
        const body: unknown = await response.json();
        setState({ status: "ready", operations: readOperations(body) });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ status: "error" });
      });
    return () => controller.abort();
  }, []);

  return (
    <main style={{ maxWidth: 880, margin: "0 auto", padding: "32px 20px 64px" }}>
      <h1 style={{ fontSize: 28, fontWeight: 600, margin: "0 0 8px" }}>Integration API</h1>
      <p style={{ color: "var(--fg-secondary)", marginTop: 0 }}>
        Operations an external system can call with a service account token.
      </p>
      {state.status === "loading" ? <p>Loading the Integration API reference.</p> : null}
      {state.status === "error" ? <p>Integration API reference is unavailable.</p> : null}
      {state.status === "ready"
        ? state.operations.map((operation) => (
            <section
              key={`${operation.method} ${operation.path}`}
              style={{
                background: "var(--surface)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 16,
                marginBottom: 12,
              }}
            >
              <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>
                <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" }}>
                  {operation.method} {operation.path}
                </span>
              </h2>
              {operation.summary ? <p style={{ margin: "0 0 8px" }}>{operation.summary}</p> : null}
              {operation.parameters.length > 0 ? (
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                  {operation.parameters.map((parameter) => (
                    <li key={`${parameter.where}:${parameter.name}`}>
                      {parameter.name} ({parameter.where})
                    </li>
                  ))}
                </ul>
              ) : (
                <p style={{ margin: 0, color: "var(--fg-muted)" }}>No parameters.</p>
              )}
            </section>
          ))
        : null}
    </main>
  );
}

function readOperations(body: unknown): OperationRow[] {
  if (!body || typeof body !== "object") return [];
  const paths = (body as { paths?: unknown }).paths;
  if (!paths || typeof paths !== "object") return [];
  const schemas = componentSchemas(body);
  const rows: OperationRow[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    for (const method of METHODS) {
      const operation = record[method];
      if (!operation || typeof operation !== "object") continue;
      const op = operation as Record<string, unknown>;
      const summary = typeof op.summary === "string" ? op.summary : "";
      rows.push({
        method: method.toUpperCase(),
        path,
        summary,
        parameters: readParameters(op, schemas),
      });
    }
  }
  return rows;
}

function readParameters(
  operation: Record<string, unknown>,
  schemas: Record<string, unknown>,
): ParameterRow[] {
  const rows: ParameterRow[] = [];
  if (Array.isArray(operation.parameters)) {
    for (const item of operation.parameters) {
      if (!item || typeof item !== "object") continue;
      const param = item as Record<string, unknown>;
      if (typeof param.name !== "string") continue;
      rows.push({
        name: param.name,
        where: typeof param.in === "string" ? param.in : "query",
      });
    }
  }
  const schema = jsonBodySchema(operation.requestBody);
  const resolved = resolveSchema(schema, schemas);
  const properties = resolved?.properties;
  if (properties && typeof properties === "object") {
    for (const name of Object.keys(properties)) {
      rows.push({ name, where: "body" });
    }
  }
  return rows;
}

function jsonBodySchema(requestBody: unknown): Record<string, unknown> | null {
  if (!requestBody || typeof requestBody !== "object") return null;
  const content = (requestBody as { content?: unknown }).content;
  if (!content || typeof content !== "object") return null;
  const json = (content as Record<string, unknown>)["application/json"];
  if (!json || typeof json !== "object") return null;
  const schema = (json as { schema?: unknown }).schema;
  if (!schema || typeof schema !== "object") return null;
  return schema as Record<string, unknown>;
}

function componentSchemas(body: object): Record<string, unknown> {
  const components = (body as { components?: unknown }).components;
  if (!components || typeof components !== "object") return {};
  const schemas = (components as { schemas?: unknown }).schemas;
  if (!schemas || typeof schemas !== "object") return {};
  return schemas as Record<string, unknown>;
}

function resolveSchema(
  schema: Record<string, unknown> | null,
  schemas: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!schema) return null;
  const ref = schema.$ref;
  if (typeof ref !== "string") return schema;
  const name = ref.split("/").pop();
  if (!name) return null;
  const target = schemas[name];
  if (!target || typeof target !== "object") return null;
  return target as Record<string, unknown>;
}
