import { describe, expect, it } from "vitest";

import {
  activeNodeFilterCount,
  activeRunFilterCount,
  buildNodeRunQuery,
  buildRunQuery,
  defaultNodeRunFilters,
  defaultRunFilters,
  localInputToIso,
  nodeFilterBody,
  readNodeRun,
  rangeWindow,
} from "@/lib/runFilters";

const NOW = Date.parse("2026-12-06T00:00:00.000Z");

describe("run filter query builders", () => {
  it("keeps the formal kind and omits empty filters", () => {
    expect(buildRunQuery(defaultRunFilters(), NOW)).toBe("kind=formal");
    expect(buildNodeRunQuery(defaultNodeRunFilters(), NOW)).toBe("kind=formal");
  });

  it("adds structured filters for the task runs list", () => {
    const query = buildRunQuery(
      {
        ...defaultRunFilters("debug"),
        dagId: "7",
        status: "failed",
        trigger: "scheduled",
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
      dagId: "3",
      node: "  Extract  ",
      operator: "bash",
      status: "success",
      trigger: "manual" as const,
      range: "1h" as const,
    };
    const body = nodeFilterBody(filters, NOW);
    expect(body).toEqual({
      kind: "formal",
      dag_id: 3,
      node: "Extract",
      operator: "bash",
      status: "success",
      trigger: "manual",
      started_from: "2026-12-05T23:00:00.000Z",
    });
    const params = new URLSearchParams(buildNodeRunQuery(filters, NOW));
    expect(params.get("node")).toBe("Extract");
    expect(params.get("dag_id")).toBe("3");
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
        operator: "sql_execute",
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
