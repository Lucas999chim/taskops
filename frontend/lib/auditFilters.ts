import { useCallback, useMemo, useSyncExternalStore } from "react";

import { localInputToIso, runRangeError } from "@/lib/runFilters";

export type AuditTimeRange = "24h" | "7d" | "30d" | "custom";

export type AuditTimeSelection = {
  range: AuditTimeRange;
  from: string;
  to: string;
};

export const DEFAULT_AUDIT_TIME_RANGE: AuditTimeRange = "7d";

export const AUDIT_TIME_RANGE_OPTIONS: { label: string; value: AuditTimeRange }[] = [
  { label: "Last 24 hours", value: "24h" },
  { label: "Last 7 days", value: "7d" },
  { label: "Last 30 days", value: "30d" },
  { label: "Custom", value: "custom" },
];

const AUDIT_RANGE_MS: Record<Exclude<AuditTimeRange, "custom">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

const AUDIT_TIME_EVENT = "taskops:audittimechange";
const RANGE_PARAM = "audit_range";
const FROM_PARAM = "audit_from";
const TO_PARAM = "audit_to";

export function defaultAuditTimeSelection(): AuditTimeSelection {
  return { range: DEFAULT_AUDIT_TIME_RANGE, from: "", to: "" };
}

/**
 * Resolve the API ``from`` / ``to`` bounds for an audit time selection.
 *
 * Presets send only ``from`` so an audit row written moments ago is never
 * excluded by clock skew between the browser and API. For the same reason the
 * backend applies its own bounded default when both parameters are omitted.
 */
export function auditTimeWindow(
  selection: Pick<AuditTimeSelection, "range" | "from" | "to">,
  now: number,
): { from: string | null; to: string | null } {
  if (selection.range === "custom") {
    return {
      from: localInputToIso(selection.from),
      to: localInputToIso(selection.to),
    };
  }
  return {
    from: new Date(now - AUDIT_RANGE_MS[selection.range]).toISOString(),
    to: null,
  };
}

export function auditRangeError(
  selection: Pick<AuditTimeSelection, "range" | "from" | "to">,
): string | null {
  return runRangeError(selection);
}

export function auditTimeFromSearch(search: string): AuditTimeSelection {
  const params = new URLSearchParams(search);
  const rawRange = params.get(RANGE_PARAM);
  const from = params.get(FROM_PARAM) ?? "";
  const to = params.get(TO_PARAM) ?? "";
  if (rawRange === "custom" || (rawRange === null && (from || to))) {
    return { range: "custom", from, to };
  }
  if (rawRange === "24h" || rawRange === "7d" || rawRange === "30d") {
    return { range: rawRange, from: "", to: "" };
  }
  return defaultAuditTimeSelection();
}

/** Preserve unrelated query parameters (such as the Admin tab) while syncing the audit window. */
export function auditTimeSearch(search: string, selection: AuditTimeSelection): string {
  const params = new URLSearchParams(search);
  params.delete(RANGE_PARAM);
  params.delete(FROM_PARAM);
  params.delete(TO_PARAM);
  if (selection.range === "custom") {
    params.set(RANGE_PARAM, "custom");
    if (selection.from.trim()) params.set(FROM_PARAM, selection.from);
    if (selection.to.trim()) params.set(TO_PARAM, selection.to);
  } else if (selection.range !== DEFAULT_AUDIT_TIME_RANGE) {
    params.set(RANGE_PARAM, selection.range);
  }
  return params.toString();
}

function subscribeAuditTime(callback: () => void): () => void {
  window.addEventListener("popstate", callback);
  window.addEventListener(AUDIT_TIME_EVENT, callback);
  return () => {
    window.removeEventListener("popstate", callback);
    window.removeEventListener(AUDIT_TIME_EVENT, callback);
  };
}

function currentSearch(): string {
  return window.location.search;
}

function serverSearch(): string {
  return "";
}

/**
 * Keep the audit time preset in the URL so a refresh or shared link preserves
 * the bounded window instead of falling back to an unbounded table.
 */
export function useAuditTimeSelection(): readonly [
  AuditTimeSelection,
  (next: AuditTimeSelection) => void,
] {
  const search = useSyncExternalStore(subscribeAuditTime, currentSearch, serverSearch);
  const selection = useMemo(() => auditTimeFromSearch(search), [search]);
  const update = useCallback((next: AuditTimeSelection) => {
    const current = new URLSearchParams(window.location.search).toString();
    const nextSearch = auditTimeSearch(window.location.search, next);
    if (nextSearch === current) return;
    const url = new URL(window.location.href);
    url.search = nextSearch ? `?${nextSearch}` : "";
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    window.dispatchEvent(new Event(AUDIT_TIME_EVENT));
  }, []);
  return [selection, update] as const;
}
