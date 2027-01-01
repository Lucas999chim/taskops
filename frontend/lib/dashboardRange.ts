import { useCallback, useMemo, useSyncExternalStore } from "react";

export const MACAU_ZONE = "Asia/Macau";

export type DashboardRangeKind = "24h" | "7d" | "30d" | "custom";

export const DEFAULT_DASHBOARD_RANGE: DashboardRangeKind = "24h";

export const DASHBOARD_RANGES: { value: DashboardRangeKind; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "custom", label: "Custom" },
];

export type DashboardTimeSelection = {
  range: DashboardRangeKind;
  from: string;
  to: string;
};

/** Calendar day in Macau (UTC+8) as YYYY-MM-DD. */
export function macauDate(now: number = Date.now()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: MACAU_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

/** Macau calendar day N days before the given instant. */
export function macauDateDaysAgo(days: number, now: number = Date.now()): string {
  return macauDate(now - days * 24 * 60 * 60 * 1000);
}

export const MAX_CUSTOM_RANGE_DAYS = 90;

export function customRangeError(from: string, to: string): string | null {
  if (!from || !to) return "Choose both a start and an end date";
  if (!isCalendarDate(from) || !isCalendarDate(to)) return "Dates must use YYYY-MM-DD";
  if (to < from) return "The end date cannot be before the start date";
  const days = Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
  );
  if (days > MAX_CUSTOM_RANGE_DAYS) {
    return `Custom ranges are limited to ${MAX_CUSTOM_RANGE_DAYS} days`;
  }
  return null;
}

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function dashboardQuery(
  kind: DashboardRangeKind,
  from: string,
  to: string,
  folderId: string,
): string {
  const params = new URLSearchParams();
  params.set("range", kind);
  if (kind === "custom") {
    params.set("date_from", from);
    params.set("date_to", to);
  }
  if (folderId && folderId !== "all") params.set("folder_id", folderId);
  return params.toString();
}

/** Default empty selection: the 24h preset on today's Macau calendar date. */
export function defaultDashboardTimeSelection(now: number = Date.now()): DashboardTimeSelection {
  const today = macauDate(now);
  return { range: DEFAULT_DASHBOARD_RANGE, from: today, to: today };
}

/** Read the dashboard time range from the URL, keeping custom from/to aliases. */
export function dashboardTimeFromSearch(
  search: string,
  now: number = Date.now(),
): DashboardTimeSelection {
  const params = new URLSearchParams(search);
  const today = macauDate(now);
  const rawRange = params.get("range");
  const rawFrom = params.get("from") ?? params.get("date_from") ?? "";
  const rawTo = params.get("to") ?? params.get("date_to") ?? "";
  if (rawRange === "custom" || (rawRange === null && (rawFrom || rawTo))) {
    return { range: "custom", from: rawFrom || today, to: rawTo || today };
  }
  if (rawRange === "24h" || rawRange === "7d" || rawRange === "30d") {
    return { range: rawRange, from: rawFrom || today, to: rawTo || today };
  }
  return defaultDashboardTimeSelection(now);
}

/** Preserve unrelated query parameters while syncing the dashboard time window. */
export function dashboardTimeSearch(search: string, selection: DashboardTimeSelection): string {
  const params = new URLSearchParams(search);
  for (const key of ["range", "from", "to", "date_from", "date_to"]) params.delete(key);
  if (selection.range !== DEFAULT_DASHBOARD_RANGE) params.set("range", selection.range);
  const today = macauDate();
  const from = selection.from.trim();
  const to = selection.to.trim();
  // Presets keep a previously chosen custom window as hidden query state so
  // toggling 24h/7d/30d and back to Custom does not discard the dates.
  if (from && (selection.range === "custom" || from !== today)) params.set("from", from);
  if (to && (selection.range === "custom" || to !== today)) params.set("to", to);
  return params.toString();
}

const DASHBOARD_TIME_EVENT = "taskops:dashboardtimechange";

function subscribeDashboardTime(callback: () => void): () => void {
  window.addEventListener("popstate", callback);
  window.addEventListener(DASHBOARD_TIME_EVENT, callback);
  return () => {
    window.removeEventListener("popstate", callback);
    window.removeEventListener(DASHBOARD_TIME_EVENT, callback);
  };
}

function currentSearch(): string {
  return window.location.search;
}

function serverSearch(): string {
  return "";
}

/**
 * Keep the dashboard range in the URL so deep links such as
 * `/?range=30d` or `/?range=custom&from=...&to=...` survive reloads.
 */
export function useDashboardTimeSelection(): readonly [
  DashboardTimeSelection,
  (next: DashboardTimeSelection) => void,
] {
  const search = useSyncExternalStore(subscribeDashboardTime, currentSearch, serverSearch);
  const selection = useMemo(() => dashboardTimeFromSearch(search), [search]);
  const update = useCallback((next: DashboardTimeSelection) => {
    const current = new URLSearchParams(window.location.search).toString();
    const nextSearch = dashboardTimeSearch(window.location.search, next);
    if (nextSearch === current) return;
    const url = new URL(window.location.href);
    url.search = nextSearch ? `?${nextSearch}` : "";
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    window.dispatchEvent(new Event(DASHBOARD_TIME_EVENT));
  }, []);
  return [selection, update] as const;
}

/** Runs and Node Runs refuse a Custom window longer than this many days. */
export const MAX_RUN_RANGE_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** Parse a backend timestamp; a value without a zone is naive UTC. */
function parseUtc(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  return Date.parse(hasZone ? value : `${value}Z`);
}

/**
 * Link to the Runs page pre-filtered to the dashboard's failed runs.
 *
 * The dashboard's own Custom range allows up to 90 days, so a long window is
 * clamped to its last 90 days here instead of producing a link the Runs page
 * must reject. The extra minute covers the Runs form's minute-precision end
 * rounding: a dashboard end such as ``23:59:59.999`` is rounded up to the next
 * minute when the link is opened, which would otherwise push an exact 90-day
 * window over the limit and leave the page empty.
 */
export function failedRunsHref(rangeFrom: string | null, rangeTo: string | null): string {
  const params = new URLSearchParams();
  params.set("status", "failed");
  let from = rangeFrom;
  if (rangeFrom && rangeTo) {
    const start = parseUtc(rangeFrom);
    const end = parseUtc(rangeTo);
    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end - start > MAX_RUN_RANGE_DAYS * DAY_MS - MINUTE_MS
    ) {
      from = new Date(end - MAX_RUN_RANGE_DAYS * DAY_MS + MINUTE_MS).toISOString();
    }
  }
  if (from) params.set("started_from", from);
  if (rangeTo) params.set("started_to", rangeTo);
  return `/runs?${params.toString()}`;
}

/** Convert a Macau calendar day to the UTC instant at its start or last millisecond. */
function macauDayBoundaryIso(date: string, edge: "start" | "end"): string | null {
  if (!isCalendarDate(date)) return null;
  const time = edge === "start" ? "00:00:00.000" : "23:59:59.999";
  return new Date(`${date}T${time}+08:00`).toISOString();
}

/**
 * Link to the Runs page carrying the dashboard's active time window.
 *
 * Presets pass ``range=24h|7d|30d``. A Custom window passes UTC
 * ``started_from`` / ``started_to`` instants covering the Macau calendar days
 * selected on the dashboard, clamped to the Runs page 90-day cap.
 */
export function dashboardRunsHref(
  selection: DashboardTimeSelection,
  options: { dagId?: number; nodeRuns?: boolean } = {},
): string {
  const params = new URLSearchParams();
  if (options.nodeRuns) params.set("tab", "node-runs");
  if (options.dagId !== undefined) params.set("dag_id", String(options.dagId));
  if (selection.range === "custom") {
    let from = macauDayBoundaryIso(selection.from, "start");
    const to = macauDayBoundaryIso(selection.to, "end");
    if (from && to && Date.parse(from) <= Date.parse(to)) {
      if (
        Date.parse(to) - Date.parse(from) >
        MAX_RUN_RANGE_DAYS * DAY_MS - MINUTE_MS
      ) {
        from = new Date(
          Date.parse(to) - MAX_RUN_RANGE_DAYS * DAY_MS + MINUTE_MS,
        ).toISOString();
      }
      params.set("started_from", from);
      params.set("started_to", to);
      return `/runs?${params.toString()}`;
    }
    params.set("range", DEFAULT_DASHBOARD_RANGE);
    return `/runs?${params.toString()}`;
  }
  params.set("range", selection.range);
  return `/runs?${params.toString()}`;
}
