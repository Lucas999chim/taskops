import { describe, expect, it } from "vitest";

import {
  formatDurationMs,
  formatMacauCompact,
  formatRelativeTime,
  parseRunTime,
  queueDelayLabel,
  queueDelayTooltip,
  timestampTitle,
  triggerLabel,
} from "@/lib/runDisplay";

describe("formatDurationMs", () => {
  it("uses milliseconds below one second", () => {
    expect(formatDurationMs(0)).toBe("0ms");
    expect(formatDurationMs(999)).toBe("999ms");
  });

  it("uses one decimal second below one minute", () => {
    expect(formatDurationMs(1000)).toBe("1.0s");
    expect(formatDurationMs(9840)).toBe("9.8s");
  });

  it("uses minutes and hours with stable rounding", () => {
    expect(formatDurationMs(83_000)).toBe("1m 23s");
    expect(formatDurationMs(3_660_000)).toBe("1h 1m");
  });

  it("renders a placeholder for a missing duration", () => {
    expect(formatDurationMs(null)).toBe("—");
  });
});

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");

  it("treats backend timestamps without a zone as UTC", () => {
    expect(parseRunTime("2026-12-05T11:59:30")?.toISOString()).toBe("2026-12-05T11:59:30.000Z");
  });

  it("returns humanized distances", () => {
    expect(formatRelativeTime("2026-12-05T11:59:55Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-12-05T11:59:20Z", now)).toBe("40s ago");
    expect(formatRelativeTime("2026-12-05T11:35:00Z", now)).toBe("25m ago");
    expect(formatRelativeTime("2026-12-05T09:00:00Z", now)).toBe("3h ago");
    expect(formatRelativeTime("2026-12-03T12:00:00Z", now)).toBe("2d ago");
  });

  it("renders a placeholder for an invalid timestamp", () => {
    expect(formatRelativeTime(null, now)).toBe("—");
    expect(formatRelativeTime("not-a-date", now)).toBe("—");
  });
});

describe("formatMacauCompact", () => {
  it("renders the full year, month-day and second-precision Macau time", () => {
    expect(formatMacauCompact("2026-12-06T02:14:08Z")).toBe("2026-12-06 10:14:08");
  });

  it("uses the Macau calendar year around New Year", () => {
    expect(formatMacauCompact("2025-12-31T16:30:05Z")).toBe("2026-01-01 00:30:05");
  });

  it("returns a dash for null and invalid values", () => {
    expect(formatMacauCompact(null)).toBe("—");
    expect(formatMacauCompact("not-a-date")).toBe("—");
  });
});

describe("queueDelayLabel", () => {
  it("stays hidden at or below five seconds", () => {
    expect(queueDelayLabel(null)).toBeNull();
    expect(queueDelayLabel(5000)).toBeNull();
  });

  it("formats an amber delay above the threshold", () => {
    expect(queueDelayLabel(5001)).toBe("+5s");
    expect(queueDelayLabel(42_000)).toBe("+42s");
    expect(queueDelayLabel(65_000)).toBe("+1m 5s");
  });
});

describe("queueDelayTooltip", () => {
  it("names the scheduled time for a scheduled run", () => {
    expect(queueDelayTooltip("+42s", "2026-12-06T02:14:08Z")).toBe(
      "Started 42s after the scheduled time",
    );
  });

  it("names the queue for a manual run without a scheduled time", () => {
    expect(queueDelayTooltip("+42s", null)).toBe(
      "Started 42s after the run was queued",
    );
  });
});

describe("timestampTitle", () => {
  it("combines the full Macau timestamp with relative time", () => {
    const now = Date.parse("2026-12-06T02:15:00Z");
    expect(timestampTitle("2026-12-06T02:14:08Z", now)).toBe(
      "2026-12-06 10:14:08 Asia/Macau · 52s ago",
    );
  });
});

describe("triggerLabel", () => {
  it("labels scheduled, debug, dry, try and API runs", () => {
    expect(triggerLabel({ scheduled: true })).toBe("Schedule");
    expect(triggerLabel({ kind: "debug" })).toBe("Debug");
    expect(triggerLabel({ kind: "dry" })).toBe("Dry run");
    expect(triggerLabel({ kind: "try" })).toBe("Try run");
    expect(triggerLabel({ triggered_by: "service:abc" })).toBe("API");
  });

  it("falls back to Manual for a person", () => {
    expect(triggerLabel({ triggered_by: "local-admin" })).toBe("Manual");
    expect(triggerLabel({})).toBe("Manual");
  });
});
