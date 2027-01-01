import { describe, expect, it } from "vitest";

import {
  NODE_STATUS_OPTIONS,
  TIME_RANGE_OPTIONS,
  activeNodeFilterCount,
  activeRunFilterCount,
  buildNodeRunQuery,
  buildRunQuery,
  defaultNodeRunFilters,
  defaultRunFilters,
  nodeFiltersFromParams,
  filtersFromParams,
  isoToLocalInput,
  localInputToIso,
  MAX_CUSTOM_RANGE_DAYS,
  nodeFilterBody,
  readNodeRun,
  rangeWindow,
  runRangeError,
} from "@/lib/runFilters";

const NOW = Date.parse("2026-12-06T00:00:00.000Z");

describe("run filter query builders", () => {
  it("keeps the formal kind and starts on the bounded 24h preset", () => {
    const runParams = new URLSearchParams(buildRunQuery(defaultRunFilters(), NOW));
    expect(runParams.get("kind")).toBe("formal");
    expect(runParams.get("started_from")).toBe("2026-12-05T00:00:00.000Z");
    const nodeParams = new URLSearchParams(buildNodeRunQuery(defaultNodeRunFilters(), NOW));
    expect(nodeParams.get("kind")).toBe("formal");
    expect(nodeParams.get("started_from")).toBe("2026-12-05T00:00:00.000Z");
  });

  it("adds structured filters for the task runs list", () => {
    const query = buildRunQuery(
      {
        ...defaultRunFilters("debug"),
        dagIds: ["7"],
        statuses: ["failed"],
        triggers: ["scheduled"],
        range: "24h",
      },
      NOW,
    );
    const params = new URLSearchParams(query);
    expect(params.get("kind")).toBe("debug");
    expect(params.get("dag_id")).toBe("7");
    expect(params.get("status")).toBe("failed");
    expect(params.get("trigger")).toBe("scheduled");
    expect(params.get("started_from")).toBe("2026-12-05T00:00:00.000Z");
    expect(params.get("started_to")).toBeNull();
  });

  it("sends multi-value filters as repeated query parameters", () => {
    const query = buildRunQuery(
      {
        ...defaultRunFilters(),
        dagIds: ["7", "9"],
        statuses: ["failed", "running"],
        triggers: ["scheduled", "manual"],
      },
      NOW,
    );
    const params = new URLSearchParams(query);
    expect(params.getAll("dag_id")).toEqual(["7", "9"]);
    expect(params.getAll("status")).toEqual(["failed", "running"]);
    expect(params.getAll("trigger")).toEqual(["scheduled", "manual"]);
  });

  it("supports a custom inclusive window and ignores invalid dates", () => {
    const window = rangeWindow(
      { range: "custom", from: "2026-12-01T09:30", to: "2026-12-02T10:00" },
      NOW,
    );
    expect(window.startedFrom).toBe(new Date("2026-12-01T09:30").toISOString());
    expect(window.startedTo).toBe(new Date("2026-12-02T10:00").toISOString());
    expect(rangeWindow({ range: "custom", from: "", to: "" }, NOW)).toEqual({
      startedFrom: null,
      startedTo: null,
    });
    expect(localInputToIso("not-a-date")).toBeNull();
  });

  it("builds the node runs body and serializes it for the list", () => {
    const filters = {
      ...defaultNodeRunFilters(),
      dagIds: ["3"],
      node: "  Extract  ",
      operators: ["bash"],
      statuses: ["success"],
      triggers: ["manual" as const],
      range: "1h" as const,
    };
    const body = nodeFilterBody(filters, NOW);
    expect(body).toEqual({
      kind: "formal",
      dag_ids: [3],
      node: "Extract",
      operators: ["bash"],
      statuses: ["success"],
      triggers: ["manual"],
      started_from: "2026-12-05T23:00:00.000Z",
    });
    const params = new URLSearchParams(buildNodeRunQuery(filters, NOW));
    expect(params.get("node")).toBe("Extract");
    expect(params.getAll("dag_id")).toEqual(["3"]);
    expect(params.getAll("operator")).toEqual(["bash"]);
    expect(params.getAll("status")).toEqual(["success"]);
    expect(params.getAll("trigger")).toEqual(["manual"]);
  });

  it("offers only bounded presets, without All", () => {
    expect(TIME_RANGE_OPTIONS.map((option) => option.value)).toEqual([
      "1h",
      "6h",
      "24h",
      "7d",
      "30d",
      "custom",
    ]);
    expect(TIME_RANGE_OPTIONS.some((option) => option.value === ("all" as string))).toBe(false);
  });

  it("validates the custom window and its 90-day cap", () => {
    expect(runRangeError({ range: "24h", from: "", to: "" })).toBeNull();
    expect(runRangeError({ range: "custom", from: "2026-01-01T00:00", to: "" })).toBe(
      "Choose both a start and an end for the custom range",
    );
    expect(
      runRangeError({
        range: "custom",
        from: "2026-01-02T00:00",
        to: "2026-01-01T00:00",
      }),
    ).toBe("The end cannot be before the start");
    expect(
      runRangeError({
        range: "custom",
        from: "2026-01-01T00:00",
        to: "2026-01-02T00:00",
      }),
    ).toBeNull();
    expect(
      runRangeError({
        range: "custom",
        from: "2026-01-01T00:00",
        to: "2026-04-01T00:00",
      }),
    ).toBeNull();
    expect(
      runRangeError({
        range: "custom",
        from: "2026-01-01T00:00",
        to: "2026-04-02T00:00",
      }),
    ).toBe(`Custom ranges are limited to ${MAX_CUSTOM_RANGE_DAYS} days`);
  });

  it("counts only changed filters", () => {
    expect(activeRunFilterCount(defaultRunFilters())).toBe(0);
    expect(activeRunFilterCount({ ...defaultRunFilters(), kind: "dry" })).toBe(1);
    expect(
      activeRunFilterCount({
        ...defaultRunFilters(),
        range: "custom",
        from: "2026-12-01T00:00",
      }),
    ).toBe(1);
    expect(
      activeNodeFilterCount({
        ...defaultNodeRunFilters(),
        node: "load",
        operators: ["sql_execute"],
      }),
    ).toBe(2);
  });
});

describe("readNodeRun", () => {
  const row = {
    run_id: 12,
    dag_id: 4,
    dag_name: "nightly",
    run_status: "success",
    run_kind: "formal",
    version: 3,
    scheduled: true,
    triggered_by: null,
    node_id: "extract",
    node_label: "Extract Data",
    operator: "bash",
    attempt_id: 99,
    attempt_no: 2,
    retry_index: 1,
    status: "success",
    started_at: "2026-12-05T10:00:00Z",
    finished_at: "2026-12-05T10:00:02Z",
    duration_ms: 2000,
  };

  it("parses a node run row", () => {
    expect(readNodeRun(row)).toMatchObject({
      run_id: 12,
      node_label: "Extract Data",
      attempt_no: 2,
      retry_index: 1,
      duration_ms: 2000,
    });
  });

  it("rejects a malformed row and defaults an unknown kind", () => {
    expect(readNodeRun({ ...row, run_id: "12" })).toBeNull();
    expect(readNodeRun({ ...row, run_kind: "weird" })?.run_kind).toBe("formal");
    expect(readNodeRun({ ...row, node_label: null })?.node_label).toBe("extract");
  });
});

describe("activeRunFilterCount custom range", () => {
  it("counts a custom range as soon as it is selected, before dates are filled", () => {
    const filters = { ...defaultRunFilters(), range: "custom" as const };
    expect(filters.from).toBe("");
    expect(filters.to).toBe("");
    expect(activeRunFilterCount(filters)).toBe(1);
  });

  it("ignores the default bounded preset", () => {
    expect(activeRunFilterCount(defaultRunFilters())).toBe(0);
    expect(activeRunFilterCount({ ...defaultRunFilters(), range: "7d" })).toBe(1);
  });
});

describe("NODE_STATUS_OPTIONS", () => {
  it("offers Skipped as a node status filter", () => {
    expect(NODE_STATUS_OPTIONS).toContainEqual({ label: "Skipped", value: "skipped" });
  });
});

describe("readNodeRun error summary", () => {
  it("parses a one-line failure summary and defaults it to null", () => {
    const row = {
      run_id: 1,
      dag_id: 2,
      dag_name: "task",
      run_status: "failed",
      run_kind: "formal",
      version: 1,
      scheduled: false,
      triggered_by: "admin",
      node_id: "n",
      node_label: "Node",
      operator: "bash",
      attempt_id: 3,
      attempt_no: 1,
      retry_index: 0,
      status: "failed",
      started_at: null,
      finished_at: null,
      duration_ms: null,
      error_summary: "bash exited with code 3",
    };
    expect(readNodeRun(row)?.error_summary).toBe("bash exited with code 3");
    expect(readNodeRun({ ...row, error_summary: null })?.error_summary).toBeNull();
  });
});

describe("filtersFromParams", () => {
  it("opens a dashboard failure link with the same window", () => {
    const params = new URLSearchParams(
      "status=failed&dag_id=7&started_from=2026-01-09T16:00:00&started_to=2026-01-10T15:59:59.999999",
    );
    const filters = filtersFromParams(params);
    expect(filters.statuses).toEqual(["failed"]);
    expect(filters.dagIds).toEqual(["7"]);
    expect(filters.range).toBe("custom");
    // The instant survives the round trip through the browser's local input.
    expect(new Date(localInputToIso(filters.from) ?? "").toISOString()).toBe(
      "2026-01-09T16:00:00.000Z",
    );
  });

  it("reads preset ranges from the URL and falls back to 24h for invalid values", () => {
    expect(filtersFromParams(new URLSearchParams("range=7d")).range).toBe("7d");
    expect(filtersFromParams(new URLSearchParams("range=30d")).range).toBe("30d");
    expect(filtersFromParams(new URLSearchParams("range=1h")).range).toBe("1h");
    expect(filtersFromParams(new URLSearchParams("range=999d")).range).toBe("24h");
  });

  it("keeps explicit custom boundaries ahead of a range parameter", () => {
    const filters = filtersFromParams(
      new URLSearchParams(
        "range=7d&started_from=2026-01-09T16:00:00Z&started_to=2026-01-10T15:59:59Z",
      ),
    );
    expect(filters.range).toBe("custom");
    expect(filters.from).not.toBe("");
    expect(filters.to).not.toBe("");
  });

  it("ignores unknown values and keeps the default formal kind", () => {
    const filters = filtersFromParams(
      new URLSearchParams("kind=bogus&status=bogus&dag_id=abc&trigger=bogus"),
    );
    expect(filters).toEqual(defaultRunFilters());
  });

  it("rounds the end of a linked window up so the last run stays inside", () => {
    const filters = filtersFromParams(
      new URLSearchParams(
        "status=failed&started_from=2026-01-09T16:00:12&started_to=2026-01-10T16:00:34",
      ),
    );
    expect(Date.parse(localInputToIso(filters.to) ?? "")).toBeGreaterThanOrEqual(
      Date.parse("2026-01-10T16:00:34Z"),
    );
    expect(Date.parse(localInputToIso(filters.from) ?? "")).toBeLessThanOrEqual(
      Date.parse("2026-01-09T16:00:12Z"),
    );
  });

  it("formats an ISO instant as a local datetime input", () => {
    expect(isoToLocalInput("")).toBe("");
    expect(isoToLocalInput("not-a-date")).toBe("");
    // Whatever the machine zone, the input round-trips to the same instant.
    expect(localInputToIso(isoToLocalInput("2026-01-09T16:00:00"))).toBe(
      "2026-01-09T16:00:00.000Z",
    );
  });
});

describe("nodeFiltersFromParams", () => {
  it("reads the dashboard Clear link filters", () => {
    const params = new URLSearchParams("dag_id=12&status=failed&node=load&operator=bash");
    const filters = nodeFiltersFromParams(params);
    expect(filters.dagIds).toEqual(["12"]);
    expect(filters.statuses).toEqual(["failed"]);
    expect(filters.node).toBe("load");
    expect(filters.operators).toEqual(["bash"]);
  });

  it("keeps node-only statuses such as skipped and rescheduled and drops unknown ones", () => {
    const filters = nodeFiltersFromParams(
      new URLSearchParams("status=skipped&status=rescheduled&status=failed&status=bogus"),
    );
    expect(filters.statuses).toEqual(["skipped", "rescheduled", "failed"]);
  });

  it("reads a node runs range parameter from the URL", () => {
    const filters = nodeFiltersFromParams(new URLSearchParams("tab=node-runs&range=30d"));
    expect(filters.range).toBe("30d");
    expect(filters.statuses).toEqual([]);
  });

  it("keeps a custom plugin operator id from the URL", () => {
    const filters = nodeFiltersFromParams(new URLSearchParams("operator=example_echo"));
    expect(filters.operators).toEqual(["example_echo"]);
    expect(filters.node).toBe("");
  });

  it("ignores an operator id that cannot come from a plugin", () => {
    const filters = nodeFiltersFromParams(new URLSearchParams("operator=not%20an%20id!"));
    expect(filters.operators).toEqual([]);
    expect(filters.node).toBe("");
  });
});
