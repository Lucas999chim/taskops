import { describe, expect, it } from "vitest";

import {
  defaultTime,
  englishDate,
  englishDateTime,
  englishDayLabel,
  englishMonth,
  isYmd,
  localDateTimeValue,
  monthCells,
  pad2,
  parseLocalDateTime,
  parseYmd,
  shiftMonth,
  todayLocalYmd,
  WEEKDAYS,
  ymdFromParts,
} from "@/lib/calendarPicker";

describe("calendar picker helpers", () => {
  it("validates and formats calendar dates in English", () => {
    expect(isYmd("2026-12-10")).toBe(true);
    expect(isYmd("2026-02-30")).toBe(false);
    expect(isYmd("10/12/2026")).toBe(false);
    expect(englishDate("2026-12-10")).toBe("Dec 10, 2026");
    expect(englishDayLabel("2026-01-01")).toBe("January 1, 2026");
    expect(englishMonth(2026, 12)).toBe("December 2026");
    expect(ymdFromParts(2026, 1, 5)).toBe("2026-01-05");
    expect(pad2(7)).toBe("07");
  });

  it("builds six Sunday-first calendar rows", () => {
    const cells = monthCells(2026, 12);
    expect(cells).toHaveLength(42);
    // December 1, 2026 is a Tuesday, so the grid starts on Sunday Nov 29.
    expect(cells[0].ymd).toBe("2026-11-29");
    expect(cells[2].ymd).toBe("2026-12-01");
    expect(cells[2].inMonth).toBe(true);
    expect(WEEKDAYS[cells[2].day % 7]).toBeTypeOf("string");
    expect(cells.filter((cell) => cell.inMonth)).toHaveLength(31);
  });

  it("shifts months across year boundaries", () => {
    expect(shiftMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
    expect(shiftMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth(2026, 6, 0)).toEqual({ year: 2026, month: 6 });
  });

  it("parses the datetime-local value and renders it in English", () => {
    expect(parseLocalDateTime("2026-12-10T14:30")).toEqual({
      date: "2026-12-10",
      hour: 14,
      minute: 30,
    });
    expect(parseLocalDateTime("2026-12-10 14:30")).toBeNull();
    expect(parseLocalDateTime("2026-12-10T24:00")).toBeNull();
    expect(localDateTimeValue("2026-12-10", 4, 5)).toBe("2026-12-10T04:05");
    expect(englishDateTime("2026-12-10", 14, 30)).toBe("Dec 10, 2026 · 14:30");
    expect(parseYmd("2026-12-10")).toEqual({ year: 2026, month: 12, day: 10 });
  });

  it("uses local time for today and the default clock time", () => {
    const now = new Date(2026, 11, 10, 9, 7, 0);
    expect(todayLocalYmd(now)).toBe("2026-12-10");
    expect(defaultTime(now)).toEqual({ hour: 9, minute: 7 });
  });
});
