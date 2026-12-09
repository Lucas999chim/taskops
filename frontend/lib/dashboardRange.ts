export const MACAU_ZONE = "Asia/Macau";

export type DashboardRangeKind = "24h" | "7d" | "custom";

export const DASHBOARD_RANGES: { value: DashboardRangeKind; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "custom", label: "Custom range" },
];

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

export const MAX_CUSTOM_RANGE_DAYS = 366;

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
 * The dashboard's own Custom range allows up to 366 days, so a long window is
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
