import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import {
  evictQueryCache,
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";

export type OperatorScriptsPayload = {
  root_configured: boolean;
  scripts: string[];
  truncated: boolean;
};

export type OperatorScriptsLoad = OperatorScriptsPayload & {
  failed: boolean;
};

export const OPERATOR_SCRIPTS_CACHE_KEY = "operators:scripts";
const SCRIPTS_TTL_MS = 30_000;

let inflight: Promise<OperatorScriptsLoad> | null = null;
let inflightEpoch = -1;

const EMPTY_SCRIPTS: OperatorScriptsPayload = {
  root_configured: false,
  scripts: [],
  truncated: false,
};

function isSafeRelativePythonPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;
  if (!trimmed.endsWith(".py")) return false;
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) return false;
  const parts = trimmed.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

/** Tolerant parser for `GET /operators/scripts`. Returns null on an invalid envelope. */
export function readOperatorScripts(raw: unknown): OperatorScriptsPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.root_configured !== "boolean") return null;
  if (typeof record.truncated !== "boolean") return null;
  if (!Array.isArray(record.scripts)) return null;
  const scripts = record.scripts.filter(isSafeRelativePythonPath);
  return {
    root_configured: record.root_configured,
    scripts,
    truncated: record.truncated,
  };
}

async function fetchOperatorScripts(epoch: number): Promise<OperatorScriptsLoad> {
  try {
    const response = await apiFetch("/operators/scripts");
    if (!response.ok) {
      invalidateQueryCacheForStatus(OPERATOR_SCRIPTS_CACHE_KEY, response.status);
      return { ...EMPTY_SCRIPTS, failed: true };
    }
    const body: unknown = await response.json().catch(() => null);
    const parsed = readOperatorScripts(body);
    if (!parsed) {
      return { ...EMPTY_SCRIPTS, failed: true };
    }
    setQueryCache(OPERATOR_SCRIPTS_CACHE_KEY, parsed, { ttlMs: SCRIPTS_TTL_MS, epoch });
    return { ...parsed, failed: false };
  } catch {
    return { ...EMPTY_SCRIPTS, failed: true };
  }
}

export function requestOperatorScripts(options: { force?: boolean } = {}): Promise<OperatorScriptsLoad> {
  const epoch = getQueryCacheEpoch();
  if (options.force) {
    evictQueryCache(OPERATOR_SCRIPTS_CACHE_KEY);
  } else {
    const cached = getQueryCache<OperatorScriptsPayload>(OPERATOR_SCRIPTS_CACHE_KEY);
    if (cached) {
      return Promise.resolve({ ...cached, failed: false });
    }
    if (inflight && inflightEpoch === epoch) {
      return inflight;
    }
  }
  const request = fetchOperatorScripts(epoch).then((result) => {
    if (inflight === request) {
      inflight = null;
    }
    return result;
  });
  inflight = request;
  inflightEpoch = epoch;
  return request;
}

/** Test seam: clear the cached script listing and in-flight promise. */
export function resetOperatorScriptsCache(): void {
  evictQueryCache(OPERATOR_SCRIPTS_CACHE_KEY);
  inflight = null;
  inflightEpoch = -1;
}

export function useOperatorScripts(enabled: boolean) {
  const cached = enabled
    ? getQueryCache<OperatorScriptsPayload>(OPERATOR_SCRIPTS_CACHE_KEY)
    : undefined;
  const [state, setState] = useState<{
    data: OperatorScriptsPayload;
    loaded: boolean;
    refreshing: boolean;
    failed: boolean;
  }>({
    data: EMPTY_SCRIPTS,
    loaded: false,
    refreshing: false,
    failed: false,
  });

  useEffect(() => {
    if (!enabled) return;
    if (getQueryCache<OperatorScriptsPayload>(OPERATOR_SCRIPTS_CACHE_KEY)) return;
    let alive = true;
    void requestOperatorScripts().then((result) => {
      if (!alive) return;
      setState({
        data: {
          root_configured: result.root_configured,
          scripts: result.scripts,
          truncated: result.truncated,
        },
        loaded: true,
        refreshing: false,
        failed: result.failed,
      });
    });
    return () => {
      alive = false;
    };
  }, [enabled]);

  const refresh = useCallback(() => {
    const currentCached = getQueryCache<OperatorScriptsPayload>(OPERATOR_SCRIPTS_CACHE_KEY);
    setState((prev) => ({
      ...prev,
      data: currentCached ?? prev.data,
      refreshing: true,
      failed: false,
    }));
    void requestOperatorScripts({ force: true }).then((result) => {
      setState({
        data: {
          root_configured: result.root_configured,
          scripts: result.scripts,
          truncated: result.truncated,
        },
        loaded: true,
        refreshing: false,
        failed: result.failed,
      });
    });
  }, []);

  const effective = state.refreshing ? state.data : (cached ?? state.data);
  const loading = enabled && (state.refreshing || (!cached && !state.loaded));

  return {
    rootConfigured: effective.root_configured,
    scripts: effective.scripts,
    truncated: effective.truncated,
    loading,
    failed: cached && !state.refreshing ? false : state.failed,
    refresh,
  };
}
