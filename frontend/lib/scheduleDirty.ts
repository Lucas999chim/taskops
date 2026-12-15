/** Compare the Schedule form against the last loaded server schedule. */
export const SCHEDULE_ZONE_FALLBACK = "Asia/Macau";

export type StoredSchedule = {
  enabled: boolean;
  catch_up: boolean;
  cron: string | null;
  daily_time: string | null;
  timezone: string | null;
  start: string | null;
  end: string | null;
};

export type ScheduleFormValues = {
  enabled: boolean;
  catchUp: boolean;
  cron: string;
  dailyTime: string;
  timeZone: string;
  start: string;
  end: string;
};

function normalizedText(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

function normalizedZone(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? SCHEDULE_ZONE_FALLBACK : trimmed;
}

export function scheduleFormDirty(
  saved: StoredSchedule | null,
  values: ScheduleFormValues,
): boolean {
  if (!saved) return false;
  return (
    values.enabled !== saved.enabled ||
    values.catchUp !== saved.catch_up ||
    normalizedText(values.cron) !== normalizedText(saved.cron) ||
    normalizedText(values.dailyTime) !== normalizedText(saved.daily_time) ||
    normalizedZone(values.timeZone) !== normalizedZone(saved.timezone) ||
    normalizedText(values.start) !== normalizedText(saved.start) ||
    normalizedText(values.end) !== normalizedText(saved.end)
  );
}
