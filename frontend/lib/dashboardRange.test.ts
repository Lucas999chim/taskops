import { describe, expect, it } from "vitest";

import {
  DASHBOARD_RANGES,
  DEFAULT_DASHBOARD_RANGE,
  customRangeError,
  dashboardQuery,
  dashboardRunsHref,
  dashboardTimeFromSearch,
  dashboardTimeSearch,
  failedRunsHref,
  isCalendarDate,
  macauDate,
  macauDateDaysAgo,
} from "@/lib/dashboardRange";

describe("macauDate", () => {
  it("uses the Macau calendar day, not UTC", () => {
    // 2026-01-10T15:30Z is 23:30 on 10 January in Macau.
    expect(macauDate(Date.parse("2026-01-10T15:30:00Z"))).toBe("2026-01-10");
    // 2026-01-10T16:30Z is 00:30 on 11 January in Macau.
    expect(macauDate(Date.parse("2026-01-10T16:30:00Z"))).toBe("2026-01-11");
  });

  it("walks back whole days", () => {
    const now = Date.parse("2026-01-10T16:30:00Z"); // 11 Jan in Macau
    expect(macauDateDaysAgo(1, now)).toBe("2026-01-10");
    expect(macauDateDaysAgo(7, now)).toBe("2026-01-04");
  });
});

describe("custom range validation", () => {
  it("accepts real calendar dates in order", () => {
    expect(isCalendarDate("2026-01-10")).toBe(true);
    expect(isCalendarDate("2026-02-30")).toBe(false);
    expect(customRangeError("2026-01-01", "2026-01-10")).toBeNull();
  });

  it("rejects missing, inverted or malformed dates", () => {
    expect(customRangeError("", "2026-01-10")).toMatch(/both/i);
    expect(customRangeError("2026-01-10", "2026-01-01")).toMatch(/before/i);
    expect(customRangeError("2026-1-1", "2026-01-10")).toMatch(/YYYY-MM-DD/);
  });

  it("caps the span at 90 days before asking the server", () => {
    expect(customRangeError("2020-01-01", "2026-12-06")).toMatch(/90 days/);
    expect(customRangeError("2026-01-01", "2026-04-02")).toMatch(/90 days/);
    expect(customRangeError("2026-01-01", "2026-04-01")).toBeNull();
    expect(customRangeError("2025-01-01", "2025-03-31")).toBeNull();
  });
});

describe("dashboard ranges", () => {
  it("offers compact 24h/7d/30d/Custom presets with 24h as the default", () => {
    expect(DEFAULT_DASHBOARD_RANGE).toBe("24h");
    expect(DASHBOARD_RANGES.map((option) => option.label)).toEqual([
      "24h",
      "7d",
      "30d",
      "Custom",
    ]);
    expect(DASHBOARD_RANGES.map((option) => option.value)).toEqual([
      "24h",
      "7d",
      "30d",
      "custom",
    ]);
  });

  it("reads deep-linked ranges and preserves custom from/to aliases", () => {
    const now = Date.parse("2026-01-11T16:30:00Z");
    expect(dashboardTimeFromSearch("?range=7d", now)).toEqual({
      range: "7d",
      from: "2026-01-12",
      to: "2026-01-12",
    });
    expect(dashboardTimeFromSearch("?range=30d", now).range).toBe("30d");
    expect(
      dashboardTimeFromSearch(
        "?range=custom&from=2026-01-01&to=2026-01-10",
        now,
      ),
    ).toEqual({ range: "custom", from: "2026-01-01", to: "2026-01-10" });
    expect(
      dashboardTimeFromSearch("?date_from=2026-01-02&date_to=2026-01-09", now),
    ).toEqual({ range: "custom", from: "2026-01-02", to: "2026-01-09" });
    expect(dashboardTimeFromSearch("", now)).toEqual({
      range: "24h",
      from: "2026-01-12",
      to: "2026-01-12",
    });
  });

  it("writes the selected range and custom dates to the URL without losing other params", () => {
    expect(
      dashboardTimeSearch("?foo=bar", { range: "30d", from: "", to: "" }),
    ).toBe("foo=bar&range=30d");
    expect(
      dashboardTimeSearch("?foo=bar&range=7d", {
        range: "custom",
        from: "2026-01-01",
        to: "2026-01-10",
      }),
    ).toBe("foo=bar&range=custom&from=2026-01-01&to=2026-01-10");
    expect(
      dashboardTimeSearch("?range=custom&from=2026-01-01&to=2026-01-10", {
        range: "24h",
        from: "",
        to: "",
      }),
    ).toBe("");
  });
});

describe("dashboardQuery", () => {
  it("sends the Macau calendar dates for a custom range", () => {
    expect(dashboardQuery("custom", "2026-01-01", "2026-01-10", "all")).toBe(
      "range=custom&date_from=2026-01-01&date_to=2026-01-10",
    );
  });

  it("omits custom dates for the fixed ranges and adds the folder filter", () => {
    expect(dashboardQuery("24h", "2026-01-01", "2026-01-10", "3")).toBe(
      "range=24h&folder_id=3",
    );
    expect(dashboardQuery("7d", "", "", "all")).toBe("range=7d");
    expect(dashboardQuery("30d", "", "", "all")).toBe("range=30d");
  });
});

describe("failedRunsHref", () => {
  it("links to the failed task runs inside the dashboard window", () => {
    const href = failedRunsHref("2026-01-09T16:00:00", "2026-01-10T15:59:59.999999");
    expect(href).toContain("/runs?");
    expect(href).toContain("status=failed");
    expect(href).toContain("started_from=2026-01-09T16%3A00%3A00");
  });

  it("clamps a dashboard window longer than the Runs 90-day cap", () => {
    const href = failedRunsHref("2025-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const params = new URLSearchParams(href.split("?")[1]);
    expect(params.get("started_to")).toBe("2026-01-01T00:00:00Z");
    expect(params.get("started_from")).toBe("2025-10-03T00:01:00.000Z");
  });

  it("leaves room for the Runs form's minute-rounded end", () => {
    // A dashboard day end has microseconds; the Runs form rounds it up to the
    // next minute, so an exact 90-day clamp would land at 90 days + 1 minute.
    const href = failedRunsHref(
      "2026-09-11T15:59:59.999Z",
      "2026-12-10T15:59:59.999999Z",
    );
    const params = new URLSearchParams(href.split("?")[1]);
    expect(params.get("started_from")).toBe("2026-09-11T16:00:59.999Z");
  });

  it("clamps a naive-UTC window without shifting it by the browser zone", () => {
    // The dashboard API returns naive UTC. Parsing it as local time would move
    // the clamped start by the UTC offset and make a 90-day link 90 days + 8h.
    const href = failedRunsHref(
      "2026-09-01T16:00:00",
      "2026-12-10T15:59:59.999999",
    );
    const params = new URLSearchParams(href.split("?")[1]);
    expect(params.get("started_from")).toBe("2026-09-11T16:00:59.999Z");
    expect(params.get("started_to")).toBe("2026-12-10T15:59:59.999999");
  });
});

describe("dashboardRunsHref", () => {
  it("preserves preset ranges with an optional task link", () => {
    expect(dashboardRunsHref({ range: "24h", from: "2026-01-01", to: "2026-01-01" })).toBe(
      "/runs?range=24h",
    );
    const taskHref = dashboardRunsHref(
      { range: "7d", from: "2026-01-01", to: "2026-01-01" },
      { dagId: 5 },
    );
    expect(taskHref).toBe("/runs?dag_id=5&range=7d");
    const clearHref = dashboardRunsHref(
      { range: "30d", from: "2026-01-01", to: "2026-01-01" },
      { dagId: 5, nodeRuns: true },
    );
    expect(clearHref).toBe("/runs?tab=node-runs&dag_id=5&range=30d");
  });

  it("converts a Custom Macau calendar window to UTC instants", () => {
    const href = dashboardRunsHref(
      { range: "custom", from: "2026-12-30", to: "2026-12-31" },
      { dagId: 8, nodeRuns: true },
    );
    const params = new URLSearchParams(href.split("?")[1]);
    expect(params.get("tab")).toBe("node-runs");
    expect(params.get("dag_id")).toBe("8");
    expect(params.get("range")).toBeNull();
    expect(params.get("started_from")).toBe("2026-12-29T16:00:00.000Z");
    expect(params.get("started_to")).toBe("2026-12-31T15:59:59.999Z");
  });

  it("clamps a Custom window to the Runs 90-day cap and falls back for invalid dates", () => {
    const longHref = dashboardRunsHref({
      range: "custom",
      from: "2026-01-01",
      to: "2026-12-31",
    });
    const longParams = new URLSearchParams(longHref.split("?")[1]);
    const from = Date.parse(longParams.get("started_from") ?? "");
    const to = Date.parse(longParams.get("started_to") ?? "");
    expect(to - from).toBeLessThanOrEqual(90 * 86_400_000);
    expect(dashboardRunsHref({ range: "custom", from: "bad", to: "2026-12-31" })).toBe(
      "/runs?range=24h",
    );
  });
});
