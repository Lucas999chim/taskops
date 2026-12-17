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
  hostsLoading: boolean;
  sources: readonly NamedConnection[];
  sourcesFailed: boolean;
  sourcesLoading: boolean;
  http: readonly NamedConnection[];
  httpFailed: boolean;
  httpLoading: boolean;
  smtp: readonly NamedConnection[];
  smtpFailed: boolean;
  smtpLoading: boolean;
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
    hostsLoading: hosts.loading,
    sources: sources.rows,
    sourcesFailed: sources.failed,
    sourcesLoading: sources.loading,
    http: http.rows,
    httpFailed: http.failed,
    httpLoading: http.loading,
    smtp: smtp.rows,
    smtpFailed: smtp.failed,
    smtpLoading: smtp.loading,
  };
}

type NamedConnectionsState = {
  rows: NamedConnection[];
  failed: boolean;
  /** Path of the last settled request; null while disabled so re-enabling loads at once. */
  settledPath: string | null;
};

function useNamedConnections(path: string, enabled = true): NamedConnectionsState & { loading: boolean } {
  const [state, setState] = useState<NamedConnectionsState>({
    rows: [],
    failed: false,
    settledPath: null,
  });
  const loading = enabled && state.settledPath !== path;

  useEffect(() => {
    if (!enabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState((current) =>
        current.settledPath === null ? current : { ...current, settledPath: null },
      );
      return;
    }
    let stopped = false;
    void (async () => {
      try {
        const response = await apiFetch(path);
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        const rows = response.ok ? readNamedConnections(body) : null;
        setState(
          rows
            ? { rows, failed: false, settledPath: path }
            : { rows: [], failed: true, settledPath: path },
        );
      } catch {
        if (!stopped) setState({ rows: [], failed: true, settledPath: path });
      }
    })();
    return () => {
      stopped = true;
    };
  }, [enabled, path]);

  return { ...state, loading };
}
