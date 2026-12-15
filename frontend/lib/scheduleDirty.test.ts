import { describe, expect, it } from "vitest";

import { SCHEDULE_ZONE_FALLBACK, scheduleFormDirty, type StoredSchedule } from "@/lib/scheduleDirty";

const saved: StoredSchedule = {
  enabled: true,
  catch_up: true,
  cron: "0 9 * * *",
  daily_time: null,
  timezone: "Asia/Macau",
  start: null,
  end: null,
};

function form(overrides: Partial<Parameters<typeof scheduleFormDirty>[1]> = {}) {
  return {
    enabled: true,
    catchUp: true,
    cron: "0 9 * * *",
    dailyTime: "",
    timeZone: "Asia/Macau",
    start: "",
    end: "",
    ...overrides,
  };
}

describe("scheduleFormDirty", () => {
  it("is clean when the form matches the loaded schedule", () => {
    expect(scheduleFormDirty(saved, form())).toBe(false);
    expect(scheduleFormDirty(saved, form({ cron: " 0 9 * * * " }))).toBe(false);
  });

  it("detects changes to any saved field", () => {
    expect(scheduleFormDirty(saved, form({ enabled: false }))).toBe(true);
    expect(scheduleFormDirty(saved, form({ cron: "0 10 * * *" }))).toBe(true);
    expect(scheduleFormDirty(saved, form({ timeZone: "UTC" }))).toBe(true);
    expect(scheduleFormDirty(saved, form({ start: "2026-12-16 09:00" }))).toBe(true);
  });

  it("uses the fallback timezone for a schedule stored without one", () => {
    const zoneless = { ...saved, timezone: null };
    expect(scheduleFormDirty(zoneless, form({ timeZone: SCHEDULE_ZONE_FALLBACK }))).toBe(false);
    expect(scheduleFormDirty(zoneless, form({ timeZone: "UTC" }))).toBe(true);
  });

  it("never marks an unloaded or unpublished schedule dirty", () => {
    expect(scheduleFormDirty(null, form({ enabled: false, cron: "" }))).toBe(false);
  });
});
