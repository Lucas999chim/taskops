import { describe, expect, it } from "vitest";

import {
  AUDIT_TIME_RANGE_OPTIONS,
  DEFAULT_AUDIT_TIME_RANGE,
  auditRangeError,
  auditTimeFromSearch,
  auditTimeSearch,
  auditTimeWindow,
  defaultAuditTimeSelection,
} from "@/lib/auditFilters";

const NOW = Date.parse("2026-12-31T00:00:00.000Z");

describe("audit date presets", () => {
  it("defaults to Last 7 days and offers only bounded presets plus Custom", () => {
    expect(DEFAULT_AUDIT_TIME_RANGE).toBe("7d");
    expect(defaultAuditTimeSelection()).toEqual({ range: "7d", from: "", to: "" });
    expect(AUDIT_TIME_RANGE_OPTIONS.map((option) => option.label)).toEqual([
      "Last 24 hours",
      "Last 7 days",
      "Last 30 days",
      "Custom",
    ]);
    expect(AUDIT_TIME_RANGE_OPTIONS.some((option) => option.value === ("all" as string))).toBe(
      false,
    );
  });

  it("builds UTC bounds for presets and a local custom window", () => {
    expect(auditTimeWindow({ range: "24h", from: "", to: "" }, NOW)).toEqual({
      from: "2026-12-30T00:00:00.000Z",
      to: null,
    });
    expect(auditTimeWindow({ range: "7d", from: "", to: "" }, NOW)).toEqual({
      from: "2026-12-24T00:00:00.000Z",
      to: null,
    });
    expect(auditTimeWindow({ range: "30d", from: "", to: "" }, NOW)).toEqual({
      from: "2026-12-01T00:00:00.000Z",
      to: null,
    });
    expect(
      auditTimeWindow({ range: "custom", from: "2026-12-30T09:30", to: "2026-12-31T09:30" }, NOW),
    ).toEqual({
      from: new Date("2026-12-30T09:30").toISOString(),
      to: new Date("2026-12-31T09:30").toISOString(),
    });
  });

  it("reuses the 90-day custom cap and order validation", () => {
    expect(auditRangeError({ range: "7d", from: "", to: "" })).toBeNull();
    expect(auditRangeError({ range: "custom", from: "2026-01-01T00:00", to: "" })).toBe(
      "Choose both a start and an end for the custom range",
    );
    expect(
      auditRangeError({ range: "custom", from: "2026-01-02T00:00", to: "2026-01-01T00:00" }),
    ).toBe("The end cannot be before the start");
    expect(
      auditRangeError({ range: "custom", from: "2026-01-01T00:00", to: "2026-04-02T00:00" }),
    ).toBe("Custom ranges are limited to 90 days");
    expect(
      auditRangeError({ range: "custom", from: "2026-01-01T00:00", to: "2026-04-01T00:00" }),
    ).toBeNull();
  });

  it("keeps the selected preset and custom window in the URL query without losing tab", () => {
    expect(auditTimeFromSearch("?tab=audit")).toEqual({ range: "7d", from: "", to: "" });
    const thirty = auditTimeSearch("?tab=audit", { range: "30d", from: "", to: "" });
    expect(thirty).toBe("tab=audit&audit_range=30d");
    expect(auditTimeFromSearch(`?${thirty}`)).toEqual({ range: "30d", from: "", to: "" });

    const custom = auditTimeSearch("?tab=audit&foo=bar", {
      range: "custom",
      from: "2026-12-01T08:00",
      to: "2026-12-31T08:00",
    });
    const params = new URLSearchParams(custom);
    expect(params.get("tab")).toBe("audit");
    expect(params.get("foo")).toBe("bar");
    expect(params.get("audit_range")).toBe("custom");
    expect(auditTimeFromSearch(`?${custom}`)).toEqual({
      range: "custom",
      from: "2026-12-01T08:00",
      to: "2026-12-31T08:00",
    });

    expect(auditTimeSearch(`?${custom}`, defaultAuditTimeSelection())).toBe("tab=audit&foo=bar");
  });
});
