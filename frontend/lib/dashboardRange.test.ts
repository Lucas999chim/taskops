import { describe, expect, it } from "vitest";

import {
  customRangeError,
  dashboardQuery,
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

  it("caps the span before asking the server", () => {
    expect(customRangeError("2020-01-01", "2026-12-06")).toMatch(/366 days/);
    expect(customRangeError("2025-01-01", "2026-01-01")).toBeNull();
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
