import { describe, expect, it } from "vitest";

import { nodeSummary, type NodeSummaryConnections } from "@/lib/nodeSummary";
import type { DagNode } from "@/lib/dagDefinition";

const connections: NodeSummaryConnections = {
  sources: [{ id: "1", name: "Warehouse" }],
  hosts: [{ id: "2", name: "Prod SFTP" }],
  http: [{ id: "3", name: "Orders API" }],
  smtp: [{ id: "4", name: "Mail Relay" }],
};

function node(operator: string, config: Record<string, unknown>): Pick<DagNode, "operator" | "config"> {
  return { operator, config };
}

describe("nodeSummary", () => {
  it("resolves SQL data source names and falls back to the stored reference", () => {
    for (const operator of ["sql_execute", "sql_check", "sql_branch", "sql_export"]) {
      expect(nodeSummary(node(operator, { data_source: "1" }), connections)).toBe("Warehouse");
      expect(nodeSummary(node(operator, { data_source: "Warehouse" }), connections)).toBe(
        "Warehouse",
      );
    }
    expect(
      nodeSummary(
        node("file_import", { data_source: "1", target_table: "public.orders" }),
        connections,
      ),
    ).toBe("public.orders");
    expect(
      nodeSummary(node("file_import", { data_source: "1", target_table: "" }), connections),
    ).toBe("Warehouse");
    expect(
      nodeSummary(
        node("file_compress", {
          action: "compress",
          format: "zip",
          output_path: "archives/orders.zip",
        }),
        connections,
      ),
    ).toBe("Compress ZIP · archives/orders.zip");
    expect(
      nodeSummary(
        node("file_compress", {
          action: "extract",
          format: "gzip",
          output_path: "restored/data.csv",
        }),
        connections,
      ),
    ).toBe("Extract GZIP · restored/data.csv");
    expect(nodeSummary(node("file_compress", { action: "extract" }), connections)).toBe(
      "Extract ZIP",
    );
    expect(nodeSummary(node("sql_execute", { data_source: "42" }), connections)).toBe("42");
    expect(nodeSummary(node("sql_execute", { data_source: "42" }))).toBe("42");
    expect(nodeSummary(node("sql_execute", { data_source: "" }), connections)).toBe("");
    expect(nodeSummary(node("sql_sensor", { data_source: "1", sql: "select 1" }), connections))
      .toBe("Warehouse");
    expect(
      nodeSummary(node("sql_sensor", { data_source: "", poke_interval_seconds: 45 }), connections),
    ).toBe("Every 45s");
  });

  it("resolves SSH and SFTP host names with direction labels", () => {
    expect(nodeSummary(node("ssh", { host: "2" }), connections)).toBe("Prod SFTP");
    expect(nodeSummary(node("ssh", { host: "legacy-host" }), connections)).toBe("legacy-host");
    expect(nodeSummary(node("sftp", { host: "2", direction: "put" }), connections)).toBe(
      "Upload · Prod SFTP",
    );
    expect(nodeSummary(node("sftp", { host: "2", direction: "get" }), connections)).toBe(
      "Download · Prod SFTP",
    );
    expect(nodeSummary(node("sftp", { host: "", direction: "put" }), connections)).toBe("");
    expect(nodeSummary(node("sftp_sensor", { host: "2" }), connections)).toBe("Prod SFTP");
    expect(
      nodeSummary(node("sftp_sensor", { host: "", match_pattern: "orders-*.csv" }), connections),
    ).toBe("orders-*.csv");
    expect(
      nodeSummary(node("sftp_sensor", { host: "", poke_interval_seconds: 30 }), connections),
    ).toBe("Every 30s");
  });

  it("summarizes HTTP requests and email recipients", () => {
    expect(
      nodeSummary(node("http", { method: "post", path: "/v1/orders" }), connections),
    ).toBe("POST /v1/orders");
    expect(nodeSummary(node("http", { http_connection: "Orders API", path: "" }), connections))
      .toBe("Orders API");
    expect(nodeSummary(node("http", { http_connection: "3" }), connections)).toBe("Orders API");
    expect(nodeSummary(node("http", {}), connections)).toBe("");
    expect(
      nodeSummary(node("http_sensor", { method: "head", path: "/jobs/42" }), connections),
    ).toBe("HEAD /jobs/42");
    expect(
      nodeSummary(node("http_sensor", { http_connection: "3", path: "" }), connections),
    ).toBe("Orders API");
    expect(
      nodeSummary(node("http_sensor", { http_connection: "", poke_interval_seconds: 45 })),
    ).toBe("Every 45s");
    expect(nodeSummary(node("send_email", { smtp_connection: "4" }), connections)).toBe(
      "Mail Relay",
    );
    expect(
      nodeSummary(
        node("send_email", { smtp_connection: "", to: "ops@example.com, dev@example.com" }),
        connections,
      ),
    ).toBe("ops@example.com");
    expect(
      nodeSummary(node("send_email", { smtp_connection: "", to: "Ops <ops@example.com>" })),
    ).toBe("ops@example.com");
    expect(nodeSummary(node("send_email", { smtp_connection: "", to: "" }))).toBe("");
  });

  it("formats Wait durations, schedule offsets, and target times", () => {
    expect(nodeSummary(node("timedelta", { seconds: 30 }))).toBe("Wait 30s");
    expect(nodeSummary(node("timedelta", { seconds: 300 }))).toBe("Wait 5m");
    expect(nodeSummary(node("timedelta", { mode: "duration", seconds: 90 }))).toBe("Wait 1m 30s");
    expect(nodeSummary(node("timedelta", { mode: "duration", seconds: 0 }))).toBe("Wait 0s");
    expect(nodeSummary(node("timedelta", { mode: "relative_schedule", offset_seconds: 300 })))
      .toBe("Schedule +5m");
    expect(
      nodeSummary(node("timedelta", { mode: "target_time", target_time: "2026-12-11T09:30:00" })),
    ).toBe("Until 2026-12-11T09:30:00");
  });

  it("shows the first non-empty command or code line and script file names", () => {
    expect(nodeSummary(node("bash", { command: "\n  echo hello  \nsecond" }))).toBe("echo hello");
    expect(nodeSummary(node("bash", { command: "   " }))).toBe("");
    expect(nodeSummary(node("python", { mode: "inline", code: "\nprint('hi')\n" }))).toBe(
      "print('hi')",
    );
    expect(nodeSummary(node("python_branch", { mode: "file", script: "etl/daily_sync.py" }))).toBe(
      "daily_sync.py",
    );
    expect(nodeSummary(node("python", { mode: "file", script: "" }))).toBe("");
    expect(
      nodeSummary(node("python_sensor", { code: "\ndef poke(context):\n  return True", poke_interval_seconds: 30 })),
    ).toBe("def poke(context):");
    expect(nodeSummary(node("python_sensor", { code: "", poke_interval_seconds: 30 }))).toBe(
      "Every 30s",
    );
  });

  it("formats Branch expressions and external task targets", () => {
    expect(
      nodeSummary(
        node("branch", {
          left_node: "n2",
          left_field: "row_count",
          op: ">",
          right_kind: "number",
          right: 5,
        }),
      ),
    ).toBe("n2.row_count > 5");
    expect(
      nodeSummary(
        node("branch", {
          left_node: "n2",
          left_field: "status",
          op: "==",
          right_kind: "string",
          right: "ok",
        }),
      ),
    ).toBe('n2.status == "ok"');
    expect(
      nodeSummary(
        node("branch", {
          left_node: "n2",
          left_field: "enabled",
          op: "!=",
          right_kind: "bool",
          right: false,
        }),
      ),
    ).toBe("n2.enabled != false");
    expect(nodeSummary(node("branch", { left_node: "", left_field: "x" }))).toBe("");
    expect(
      nodeSummary(
        node("external_task_sensor", { external_dag_id: "42", external_node_id: "" }),
      ),
    ).toBe("Task 42");
    expect(
      nodeSummary(
        node("external_task_sensor", { external_dag_id: "42", external_node_id: "extract" }),
      ),
    ).toBe("Task 42.extract");
    expect(nodeSummary(node("external_task_sensor", { external_dag_id: "" }))).toBe("");
    expect(
      nodeSummary(node("trigger_task", { target_dag_id: "42", wait_for_completion: true })),
    ).toBe("Task 42 · wait");
    expect(
      nodeSummary(node("trigger_task", { target_dag_id: "42", wait_for_completion: false })),
    ).toBe("Task 42 · fire and forget");
    expect(nodeSummary(node("trigger_task", { target_dag_id: "" }))).toBe("");
  });

  it("keeps start, empty, and custom plugin summaries compact and safe", () => {
    expect(nodeSummary(node("start", {}))).toBe("");
    expect(nodeSummary(node("empty", {}))).toBe("");
    expect(
      nodeSummary(
        node("example_echo", { message: "hello world", count: 0 }),
        connections,
        {
          category: "Examples",
          params: [
            {
              name: "message",
              label: "Message",
              type: "string",
              required: true,
              default: "",
              options: [],
              connectionKind: null,
              templateable: true,
              description: "",
            },
          ],
        },
      ),
    ).toBe("hello world");
    expect(
      nodeSummary(node("example_echo", {}), connections, { category: "Examples", params: [] }),
    ).toBe("Plugin · Examples");
    expect(nodeSummary(node("example_echo", { legacy_mode: "strict" }))).toBe("strict");
    expect(nodeSummary(node("example_echo", { timeout_seconds: 30 }))).toBe("");
  });

  it("never throws on malformed or legacy config values", () => {
    expect(nodeSummary(node("timedelta", { seconds: "oops" }))).toBe("");
    expect(nodeSummary(node("timedelta", { seconds: { legacy: true } }))).toBe("");
    expect(
      nodeSummary(node("branch", { left_node: "n2", left_field: "x", right_kind: "number", right: "bad" })),
    ).toBe("n2.x ==");
    expect(nodeSummary(node("http", { method: 5, path: null }))).toBe("");
    expect(nodeSummary(node("send_email", { to: 42 }))).toBe("");
    expect(nodeSummary({ operator: "bash", config: undefined as never })).toBe("");
  });
});


describe("short_circuit node summaries", () => {
  it("summarizes xcom, template, and sql conditions", () => {
    expect(
      nodeSummary(
        node("short_circuit", {
          mode: "xcom",
          upstream_node_id: "load",
          key: "rows",
          comparator: "gt",
          value: "0",
        }),
      ),
    ).toBe("load.rows gt 0");
    expect(
      nodeSummary(
        node("short_circuit", {
          mode: "xcom",
          upstream_node_id: "load",
          key: "ok",
          comparator: "truthy",
        }),
      ),
    ).toBe("load.ok is truthy");
    expect(
      nodeSummary(
        node("short_circuit", {
          mode: "template",
          template: "{{ var.enabled }}",
          comparator: "equals",
          value: "true",
        }),
      ),
    ).toBe("{{ var.enabled }} equals true");
    expect(
      nodeSummary(
        node("short_circuit", {
          mode: "template",
          template: "{{ input.flag }}",
          comparator: "non_empty",
        }),
      ),
    ).toBe("{{ input.flag }} · non_empty");
    expect(
      nodeSummary(node("short_circuit", { mode: "sql", data_source: "1" }), connections),
    ).toBe("Warehouse");
    expect(nodeSummary(node("short_circuit", { mode: "sql", data_source: "" }))).toBe(
      "SQL condition",
    );
  });
});
