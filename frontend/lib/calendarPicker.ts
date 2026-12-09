/** English-only calendar helpers for the custom date pickers. */

export const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"] as const;

const SHORT_DATE = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const LONG_DATE = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const MONTH_YEAR = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function isYmd(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = parseYmd(value);
  return parsed !== null && ymdFromParts(parsed.year, parsed.month, parsed.day) === value;
}

export function parseYmd(
  value: string,
): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function ymdFromParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

function utcDate(value: string): Date | null {
  const parts = parseYmd(value);
  if (!parts) return null;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
}

export function englishDate(value: string): string {
  const date = utcDate(value);
  return date ? SHORT_DATE.format(date) : "";
}

export function englishDayLabel(value: string): string {
  const date = utcDate(value);
  return date ? LONG_DATE.format(date) : "";
}

export function englishMonth(year: number, month: number): string {
  return MONTH_YEAR.format(new Date(Date.UTC(year, month - 1, 1)));
}

export function monthCells(
  year: number,
  month: number,
): { ymd: string; day: number; inMonth: boolean }[] {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const start = new Date(Date.UTC(year, month - 1, 1 - first.getUTCDay()));
  return Array.from({ length: 42 }, (_value, index) => {
    const cell = new Date(start.getTime() + index * 86_400_000);
    const cellYear = cell.getUTCFullYear();
    const cellMonth = cell.getUTCMonth() + 1;
    return {
      ymd: ymdFromParts(cellYear, cellMonth, cell.getUTCDate()),
      day: cell.getUTCDate(),
      inMonth: cellYear === year && cellMonth === month,
    };
  });
}

export function shiftMonth(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12 + 12) % 12 + 1 };
}

export function todayLocalYmd(now: Date = new Date()): string {
  return ymdFromParts(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

export type LocalDateTime = { date: string; hour: number; minute: number };

/** Parse the internal ``YYYY-MM-DDTHH:mm`` value used by the runs filter. */
export function parseLocalDateTime(value: string): LocalDateTime | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  if (!isYmd(match[1])) return null;
  const hour = Number.parseInt(match[2], 10);
  const minute = Number.parseInt(match[3], 10);
  if (hour > 23 || minute > 59) return null;
  return { date: match[1], hour, minute };
}

export function localDateTimeValue(date: string, hour: number, minute: number): string {
  return `${date}T${pad2(hour)}:${pad2(minute)}`;
}

export function englishDateTime(date: string, hour: number, minute: number): string {
  const label = englishDate(date);
  return label ? `${label} · ${pad2(hour)}:${pad2(minute)}` : "";
}

/** Keep the current wall-clock time when a date is picked for the first time. */
export function defaultTime(now: Date = new Date()): { hour: number; minute: number } {
  return { hour: now.getHours(), minute: now.getMinutes() };
}
