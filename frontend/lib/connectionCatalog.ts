"use client";

import { apiFetch } from "@/lib/api";
import { useEffect, useState } from "react";

export type NamedConnection = {
  id: string;
  name: string;
};

export type ConnectionLists = {
  canManageConnections: boolean;
  hosts: readonly NamedConnection[];
  hostsFailed: boolean;
  sources: readonly NamedConnection[];
  sourcesFailed: boolean;
  http: readonly NamedConnection[];
  httpFailed: boolean;
  smtp: readonly NamedConnection[];
  smtpFailed: boolean;
};

export function readNamedConnections(body: unknown): NamedConnection[] | null {
  if (!Array.isArray(body)) return null;
  const rows: NamedConnection[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    const id =
      typeof record.id === "number"
        ? String(record.id)
        : typeof record.id === "string" && record.id.trim() !== ""
          ? record.id
          : null;
    const name = typeof record.name === "string" ? record.name : null;
    if (id === null || name === null || name === "") return null;
    rows.push({ id, name });
  }
  return rows;
}

export function matchingConnection(
  saved: string,
  rows: readonly NamedConnection[],
): NamedConnection | null {
  const trimmed = saved.trim();
  if (trimmed === "") return null;
  const byId = rows.find((row) => row.id === trimmed);
  if (byId) return byId;
  return rows.find((row) => row.name === trimmed) ?? null;
}

export function useConnectionLists(
  enabled = true,
  canManageConnections = false,
): ConnectionLists {
  const hosts = useNamedConnections("/hosts", enabled);
  const sources = useNamedConnections("/data-sources", enabled);
  const http = useNamedConnections("/http-connections", enabled);
  const smtp = useNamedConnections("/smtp-connections", enabled);
  return {
    canManageConnections,
    hosts: hosts.rows,
    hostsFailed: hosts.failed,
    sources: sources.rows,
    sourcesFailed: sources.failed,
    http: http.rows,
    httpFailed: http.failed,
    smtp: smtp.rows,
    smtpFailed: smtp.failed,
  };
}

function useNamedConnections(path: string, enabled = true): { rows: NamedConnection[]; failed: boolean } {
  const [state, setState] = useState<{ rows: NamedConnection[]; failed: boolean }>({
    rows: [],
    failed: false,
  });

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    void (async () => {
      try {
        const response = await apiFetch(path);
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        const rows = response.ok ? readNamedConnections(body) : null;
        setState(rows ? { rows, failed: false } : { rows: [], failed: true });
      } catch {
        if (!stopped) setState({ rows: [], failed: true });
      }
    })();
    return () => {
      stopped = true;
    };
  }, [enabled, path]);

  return state;
}
