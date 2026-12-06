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

/** Link to the Runs page pre-filtered to the dashboard's failed runs. */
export function failedRunsHref(rangeFrom: string | null, rangeTo: string | null): string {
  const params = new URLSearchParams();
  params.set("status", "failed");
  if (rangeFrom) params.set("started_from", rangeFrom);
  if (rangeTo) params.set("started_to", rangeTo);
  return `/runs?${params.toString()}`;
}
