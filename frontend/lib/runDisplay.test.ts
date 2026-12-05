import { describe, expect, it } from "vitest";

import { formatDurationMs, formatRelativeTime, parseRunTime } from "@/lib/runDisplay";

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
