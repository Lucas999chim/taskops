import { describe, expect, it } from "vitest";

import {
  defaultConfig,
  definitionError,
  definitionValidationIssues,
  nodeValidationIssues,
  type DagEdge,
  type DagNode,
} from "@/lib/dagDefinition";

function node(
  operator: string,
  config: Record<string, unknown> = {},
  extra: Partial<DagNode> = {},
): DagNode {
  return {
    id: "n2",
    display_name: "Node",
    operator,
    pass_output_to_downstream: false,
    config: { ...defaultConfig(operator), ...config },
    inputs: [],
    position: { x: 0, y: 0 },
    ...extra,
  };
}

function issueFields(operator: string, config: Record<string, unknown> = {}) {
  return nodeValidationIssues(node(operator, config), []).map((issue) => ({
    field: issue.field,
    tab: issue.tab,
    message: issue.message,
  }));
}

describe("nodeValidationIssues", () => {
  it("reports required fields with human-readable messages and field names", () => {
    expect(issueFields("sql_execute")).toEqual([
      {
        field: "data_source",
        tab: "config",
        message: "Data source is required.",
      },
      { field: "sql", tab: "config", message: "SQL is required." },
    ]);
    expect(issueFields("bash")).toEqual([
      { field: "command", tab: "config", message: "Command is required." },
    ]);
    expect(issueFields("ssh")).toEqual([
      { field: "host", tab: "config", message: "Host is required." },
      { field: "command", tab: "config", message: "Command is required." },
    ]);
    expect(issueFields("http")).toEqual([
      {
        field: "http_connection",
        tab: "config",
        message: "HTTP connection is required.",
      },
    ]);
    expect(issueFields("http", { body_source: "file" })).toEqual([
      {
        field: "http_connection",
        tab: "config",
        message: "HTTP connection is required.",
      },
      { field: "body_file", tab: "config", message: "Body file is required." },
    ]);
    expect(issueFields("send_email")).toEqual([
      {
        field: "smtp_connection",
        tab: "config",
        message: "SMTP connection is required.",
      },
      { field: "to", tab: "config", message: "At least one recipient is required." },
    ]);
  });

  it("uses the Advanced tab for timeout_seconds errors", () => {
    const issues = nodeValidationIssues(
      node("bash", { command: "true", timeout_seconds: "abc" }),
      [],
    );
    expect(issues).toEqual([
      {
        nodeId: "n2",
        field: "timeout_seconds",
        tab: "advanced",
        message: "Timeout must be a number between 0 and 86400 seconds.",
      },
    ]);
  });

  it("reports other required fields across built-in operators", () => {
    expect(issueFields("python", { mode: "file", script: "" })).toContainEqual({
      field: "script",
      tab: "config",
      message: "Script file is required.",
    });
    expect(issueFields("python", { mode: "inline", code: "" })).toContainEqual({
      field: "code",
      tab: "config",
      message: "Python code is required.",
    });
    expect(issueFields("sql_check")).toContainEqual({
      field: "data_source",
      tab: "config",
      message: "Data source is required.",
    });
    expect(issueFields("sql_branch", { mode: "node_id" })).toEqual([
      { field: "data_source", tab: "config", message: "Data source is required." },
      { field: "sql", tab: "config", message: "SQL is required." },
    ]);
    expect(issueFields("sql_export")).toEqual([
      { field: "data_source", tab: "config", message: "Data source is required." },
      { field: "sql", tab: "config", message: "SQL is required." },
    ]);
    expect(issueFields("sql_export", { format: "xlsx", sheets: [] })).toEqual([
      { field: "data_source", tab: "config", message: "Data source is required." },
      { field: "sheets", tab: "config", message: "Add at least one sheet." },
    ]);
    expect(
      issueFields("sql_export", { format: "xlsx", sheets: [{ name: "A", sql: " " }] }),
    ).toContainEqual({ field: "sheets", tab: "config", message: "Every sheet needs SQL." });
    expect(issueFields("sftp")).toEqual([
      { field: "host", tab: "config", message: "Host is required." },
      { field: "local_path", tab: "config", message: "Local path is required." },
      { field: "remote_path", tab: "config", message: "Remote path is required." },
    ]);
    expect(issueFields("sftp_sensor")).toEqual([
      { field: "host", tab: "config", message: "Host is required." },
      { field: "remote_path", tab: "config", message: "Remote path is required." },
      { field: "match_pattern", tab: "config", message: "Match pattern is required." },
    ]);
    expect(issueFields("sql_sensor")).toEqual([
      { field: "data_source", tab: "config", message: "Data source is required." },
      { field: "sql", tab: "config", message: "SQL is required." },
    ]);
    expect(issueFields("http_sensor")).toEqual([
      { field: "http_connection", tab: "config", message: "HTTP connection is required." },
      { field: "path", tab: "config", message: "Path is required." },
    ]);
    expect(
      issueFields("http_sensor", {
        http_connection: "api",
        path: "/status",
        method: "PUT",
        expected_status: "200,bad",
        headers: '{"X": 1}',
        poke_interval_seconds: 30.5,
        request_timeout_seconds: 61,
      }),
    ).toEqual([
      { field: "method", tab: "config", message: "Method must be GET, HEAD, or POST." },
      {
        field: "expected_status",
        tab: "config",
        message: "Expected status must list codes such as 200 or 200,202.",
      },
      {
        field: "headers",
        tab: "config",
        message: "Headers must be a JSON object with string values.",
      },
      {
        field: "poke_interval_seconds",
        tab: "config",
        message: "Check interval must be an integer between 5 and 3600 seconds.",
      },
      {
        field: "request_timeout_seconds",
        tab: "config",
        message: "Request timeout must be greater than 0 and at most 60 seconds.",
      },
    ]);
    expect(
      issueFields("http_sensor", {
        http_connection: "api",
        path: "/status",
        response_check_mode: "json_path_equals",
        json_path: "data..status",
        expected_value: "",
      }),
    ).toEqual([
      {
        field: "json_path",
        tab: "config",
        message: "JSON path must be a dotted path such as data.status.",
      },
      { field: "expected_value", tab: "config", message: "Expected value is required." },
    ]);
    expect(
      issueFields("http_sensor", {
        http_connection: "api",
        path: "/status",
        response_check_mode: "regex",
        pattern: "",
      }),
    ).toEqual([{ field: "pattern", tab: "config", message: "Pattern is required." }]);
    expect(issueFields("python_sensor")).toEqual([
      { field: "code", tab: "config", message: "Python code is required." },
    ]);
    expect(issueFields("external_task_sensor")).toEqual([
      { field: "external_dag_id", tab: "config", message: "Target task is required." },
    ]);
    expect(issueFields("timedelta", { seconds: undefined })).toEqual([
      {
        field: "seconds",
        tab: "config",
        message: "Wait seconds must be a number greater than or equal to 0.",
      },
    ]);
    expect(issueFields("timedelta", { mode: "target_time", target_time: "" })).toEqual([
      { field: "target_time", tab: "config", message: "Target time is required." },
    ]);
  });

  it("rejects RE2 backtracking syntax with a linear-time hint", () => {
    for (const [pattern, kind] of [
      ["(?=ready)", "lookahead"],
      ["(?!ready)", "lookahead"],
      ["(?<=ready)", "lookbehind"],
      ["(?<!ready)", "lookbehind"],
      [String.raw`(a)\1`, "backreference"],
      [String.raw`\1`, "backreference"],
      [String.raw`\2`, "backreference"],
      [String.raw`\9`, "backreference"],
      [String.raw`(a)\18`, "backreference"],
      [String.raw`\k<name>`, "backreference"],
      ["(?P=name)", "backreference"],
      [String.raw`\Qliteral\E(?=still-ahead)`, "lookahead"],
      [String.raw`[](?=a)](?=after-class)`, "lookahead"],
      [String.raw`(?:a)\1`, "backreference"],
    ] as const) {
      expect(
        issueFields("http_sensor", {
          http_connection: "api",
          path: "/status",
          response_check_mode: "regex",
          pattern,
        }),
      ).toEqual([
        {
          field: "pattern",
          tab: "config",
          message: `RE2 does not support ${kind} syntax; use linear-time regex syntax instead.`,
        },
      ]);
    }
    for (const pattern of [
      String.raw`ready-\d+`,
      String.raw`(?P<year>\d{4})`,
      String.raw`(?<year>\d{4})`,
      String.raw`\(?=literal\)`,
      String.raw`[(?=a)]`,
      String.raw`\\1`,
      String.raw`\Q(?=a)\E`,
      String.raw`\Q(a)\1\E`,
      String.raw`\Q\k<name>\E`,
      String.raw`\Qunterminated (?=literal)`,
      String.raw`[](?=a)]`,
      String.raw`[^](?!a)]`,
      String.raw`[[:alpha:](?=a)]`,
      "[\\](?!a)]",
      String.raw`\10`,
      String.raw`\123`,
      String.raw`(a)\10`,
      String.raw`\0`,
      String.raw`\108`,
    ]) {
      expect(
        issueFields("http_sensor", {
          http_connection: "api",
          path: "/status",
          response_check_mode: "regex",
          pattern,
        }),
      ).toEqual([]);
    }
  });

  it("reports format errors immediately with clear field metadata", () => {
    expect(issueFields("python", { mode: "file", script: "/abs/run.py" })).toEqual([
      {
        field: "script",
        tab: "config",
        message: "Script file path must be relative to PYTHON_SCRIPTS_DIR.",
      },
    ]);
    expect(issueFields("python", { mode: "file", script: "etl/../run.py" })).toEqual([
      { field: "script", tab: "config", message: "Script file path must not contain '..'." },
    ]);
    expect(issueFields("python", { mode: "file", script: "etl/run.sh" })).toEqual([
      { field: "script", tab: "config", message: "Script file must end in .py." },
    ]);
    expect(
      issueFields("timedelta", { mode: "target_time", target_time: "not-a-date" }),
    ).toEqual([
      {
        field: "target_time",
        tab: "config",
        message: "Target time must be an ISO-8601 datetime.",
      },
    ]);
    expect(
      issueFields("timedelta", {
        mode: "target_time",
        target_time: "2026-12-11T09:30:00",
        timezone: " ",
      }),
    ).toEqual([{ field: "timezone", tab: "config", message: "Time zone must not be empty." }]);
    expect(issueFields("send_email", { smtp_connection: "smtp", to: "bad" })).toEqual([
      { field: "to", tab: "config", message: "To address is invalid." },
    ]);
    expect(
      issueFields("send_email", {
        smtp_connection: "smtp",
        to: "a@example.com",
        cc: "bad",
      }),
    ).toEqual([{ field: "cc", tab: "config", message: "Cc address is invalid." }]);
    expect(
      issueFields("external_task_sensor", {
        external_dag_id: "abc",
      }),
    ).toEqual([
      {
        field: "external_dag_id",
        tab: "config",
        message: "Task id must be a positive whole number.",
      },
    ]);
    expect(
      issueFields("external_task_sensor", {
        external_dag_id: "42",
        match_mode: "exact_run_id",
        external_run_id: "",
      }),
    ).toEqual([{ field: "external_run_id", tab: "config", message: "Run id is required." }]);
    expect(
      issueFields("sftp_sensor", {
        host: "h",
        remote_path: "/in",
        match_pattern: "a/b",
      }),
    ).toEqual([
      {
        field: "match_pattern",
        tab: "config",
        message: "Match pattern cannot contain path separators.",
      },
    ]);
    expect(
      issueFields("sql_sensor", {
        data_source: "db",
        sql: "select 1",
        poke_interval_seconds: 4,
      }),
    ).toEqual([
      {
        field: "poke_interval_seconds",
        tab: "config",
        message: "Check interval must be between 5 and 86400 seconds.",
      },
    ]);
    expect(
      issueFields("sql_execute", {
        data_source: "db",
        sql: "select 1",
        allow_multi_statement: true,
        autocommit: true,
      }),
    ).toEqual([
      {
        field: "allow_multi_statement",
        tab: "config",
        message: "Allow multiple statements and autocommit cannot both be enabled.",
      },
    ]);
  });

  it("names the missing true/false branch edge on branch and boolean sql_branch", () => {
    const branch = node("branch", {
      left_node: "n1",
      left_field: "ok",
      op: "==",
      right: true,
      right_kind: "bool",
    });
    const missingBoth = nodeValidationIssues(branch, []);
    expect(missingBoth).toContainEqual({
      nodeId: "n2",
      field: "branches",
      tab: "config",
      message: "Connect both true and false branches.",
    });

    const incoming: DagEdge = { source: "n1", target: "n2" };
    const onlyTrue: DagEdge[] = [incoming, { source: "n2", target: "n3", label: "true" }];
    expect(nodeValidationIssues(branch, onlyTrue).map((issue) => issue.message)).toEqual([
      "Connect both true and false branches (missing false).",
    ]);

    const onlyFalse: DagEdge[] = [incoming, { source: "n2", target: "n3", label: "false" }];
    expect(nodeValidationIssues(branch, onlyFalse).map((issue) => issue.message)).toEqual([
      "Connect both true and false branches (missing true).",
    ]);

    const extraTrue: DagEdge[] = [
      incoming,
      { source: "n2", target: "n3", label: "true" },
      { source: "n2", target: "n4", label: "true" },
    ];
    expect(nodeValidationIssues(branch, extraTrue).map((issue) => issue.message)).toEqual([
      "Connect both true and false branches (missing false).",
    ]);

    const threeEdges: DagEdge[] = [
      incoming,
      { source: "n2", target: "n3", label: "true" },
      { source: "n2", target: "n4", label: "false" },
      { source: "n2", target: "n5" },
    ];
    expect(nodeValidationIssues(branch, threeEdges).map((issue) => issue.message)).toEqual([
      "Connect exactly one true and one false branch.",
    ]);

    const sqlBranch = node("sql_branch", {
      data_source: "db",
      sql: "select true",
      mode: undefined,
    });
    expect(nodeValidationIssues(sqlBranch, []).map((issue) => issue.field)).toEqual(["branches"]);
    expect(
      nodeValidationIssues(
        { ...sqlBranch, config: { ...sqlBranch.config, mode: "node_id" } },
        [],
      ),
    ).toEqual([]);
  });

  it("requires branch left node to be a direct upstream node", () => {
    const branch = node("branch", {
      left_node: "n9",
      left_field: "ok",
      op: "==",
      right: 1,
      right_kind: "number",
    });
    const edges: DagEdge[] = [
      { source: "n1", target: "n2" },
      { source: "n2", target: "n3", label: "true" },
      { source: "n2", target: "n4", label: "false" },
    ];
    expect(nodeValidationIssues(branch, edges)).toEqual([
      {
        nodeId: "n2",
        field: "left_node",
        tab: "config",
        message: "Value from must be a direct upstream node.",
      },
    ]);
  });

  it("skips built-in validation for start, missing plugins, and valid nodes", () => {
    const start = node("start", {}, { display_name: "Start" });
    expect(nodeValidationIssues(start, [])).toEqual([]);
    const missing = node("removed_plugin", { legacy: true });
    expect(nodeValidationIssues(missing, [])).toEqual([]);
    const valid = node("bash", { command: "echo ok", timeout_seconds: 30 });
    expect(nodeValidationIssues(valid, [])).toEqual([]);
  });

  it("flags a missing display name in the config tab", () => {
    expect(nodeValidationIssues(node("bash", { command: "true" }, { display_name: " " }), []))
      .toEqual([
        {
          nodeId: "n2",
          field: "display_name",
          tab: "config",
          message: "Node label is required.",
        },
      ]);
  });

  it("keeps the legacy definitionError contract while definitionValidationIssues lists every issue", () => {
    const definition = {
      nodes: [
        node("start", {}, { id: "start", display_name: "Start" }),
        node("sql_execute", {}, { id: "n2", display_name: "Load orders" }),
        node("bash", { command: "true", timeout_seconds: "abc" }, { id: "n3", display_name: "Bash" }),
      ],
      edges: [{ source: "start", target: "n2" }],
      variables: [],
    };
    expect(definitionError(definition)).toBe("n2: sql_execute requires data_source");
    expect(definitionValidationIssues(definition)).toEqual([
      { nodeId: "n2", field: "data_source", tab: "config", message: "Data source is required." },
      { nodeId: "n2", field: "sql", tab: "config", message: "SQL is required." },
      {
        nodeId: "n3",
        field: "timeout_seconds",
        tab: "advanced",
        message: "Timeout must be a number between 0 and 86400 seconds.",
      },
    ]);
  });

  it("preserves legacy branchDefinitionError strings through definitionError", () => {
    const definition = {
      nodes: [
        node("start", {}, { id: "start", display_name: "Start" }),
        node(
          "branch",
          { left_node: "n1", left_field: "ok", op: "==", right: 1, right_kind: "number" },
          { id: "n2", display_name: "Branch" },
        ),
        node("empty", {}, { id: "n3", display_name: "Empty" }),
      ],
      edges: [{ source: "start", target: "n2" }],
      variables: [],
    };
    expect(definitionError(definition)).toBe(
      "n2: branch requires outgoing edges labeled true and false",
    );
  });
});

describe("retry delay validation", () => {
  it("uses the Advanced tab for retry delay and backoff errors", () => {
    expect(issueFields("bash", { command: "true", retry_delay_seconds: 90000 })).toContainEqual({
      field: "retry_delay_seconds",
      tab: "advanced",
      message: "Retry delay must be a whole number between 0 and 86400 seconds.",
    });
    expect(issueFields("bash", { command: "true", retry_exponential_backoff: "yes" })).toContainEqual({
      field: "retry_exponential_backoff",
      tab: "advanced",
      message: "Exponential backoff must be true or false.",
    });
    expect(
      issueFields("empty", { retry_delay_seconds: 5 }).some(
        (issue) => issue.field === "retry_delay_seconds" && issue.tab === "advanced",
      ),
    ).toBe(true);
  });
});

describe("trigger_task validation", () => {
  it("requires a numeric target task", () => {
    expect(issueFields("trigger_task")).toEqual([
      { field: "target_dag_id", tab: "config", message: "Target task is required." },
    ]);
    expect(issueFields("trigger_task", { target_dag_id: "abc" })).toEqual([
      {
        field: "target_dag_id",
        tab: "config",
        message: "Task id must be a positive whole number.",
      },
    ]);
    expect(issueFields("trigger_task", { target_dag_id: "7" })).toEqual([]);
  });

  it("validates inputs JSON, timing, conflict policy, and booleans", () => {
    expect(issueFields("trigger_task", { target_dag_id: "7", inputs: "not json" })).toContainEqual({
      field: "inputs",
      tab: "config",
      message: "Inputs must be a JSON object.",
    });
    expect(issueFields("trigger_task", { target_dag_id: "7", inputs: "[1]" })).toContainEqual({
      field: "inputs",
      tab: "config",
      message: "Inputs must be a JSON object.",
    });
    expect(
      issueFields("trigger_task", { target_dag_id: "7", inputs: '{"region": "eu"}' }),
    ).toEqual([]);
    expect(
      issueFields("trigger_task", { target_dag_id: "7", inputs: "{{ var.payload }}" }),
    ).toEqual([]);
    expect(
      issueFields("trigger_task", { target_dag_id: "7", poke_interval_seconds: 4 }),
    ).toContainEqual({
      field: "poke_interval_seconds",
      tab: "config",
      message: "Check interval must be between 5 and 3600 seconds.",
    });
    expect(
      issueFields("trigger_task", { target_dag_id: "7", poke_interval_seconds: 3601 }),
    ).toContainEqual({
      field: "poke_interval_seconds",
      tab: "config",
      message: "Check interval must be between 5 and 3600 seconds.",
    });
    expect(
      issueFields("trigger_task", { target_dag_id: "7", on_conflict: "retry" }),
    ).toContainEqual({
      field: "on_conflict",
      tab: "config",
      message: "Conflict handling must be fail or wait.",
    });
    expect(
      issueFields("trigger_task", { target_dag_id: "7", wait_for_completion: "yes" }),
    ).toContainEqual({
      field: "wait_for_completion",
      tab: "config",
      message: "Wait for completion must be true or false.",
    });
    expect(
      issueFields("trigger_task", { target_dag_id: "7", propagate_failure: 1 }),
    ).toContainEqual({
      field: "propagate_failure",
      tab: "config",
      message: "Propagate failure must be true or false.",
    });
  });
});


describe("short_circuit validation", () => {
  it("requires the fields of the selected mode only", () => {
    expect(issueFields("short_circuit")).toEqual([
      { field: "upstream_node_id", tab: "config", message: "Upstream node is required." },
      { field: "key", tab: "config", message: "XCom key is required." },
    ]);
    expect(issueFields("short_circuit", { mode: "template" })).toEqual([
      { field: "template", tab: "config", message: "Value template is required." },
    ]);
    expect(
      issueFields("short_circuit", {
        mode: "template",
        template: "{{ var.flag }}",
        comparator: "gt",
      }),
    ).toEqual([
      {
        field: "comparator",
        tab: "config",
        message: "Comparator must be truthy, equals, not_equals, or non_empty.",
      },
    ]);
    expect(issueFields("short_circuit", { mode: "sql" })).toEqual([
      { field: "data_source", tab: "config", message: "Data source is required." },
      { field: "sql", tab: "config", message: "SQL is required." },
    ]);
    expect(
      issueFields("short_circuit", {
        mode: "sql",
        data_source: "warehouse",
        sql: "SELECT 1",
        check_mode: "maybe",
      }),
    ).toEqual([
      { field: "check_mode", tab: "config", message: "Check mode is invalid." },
    ]);
  });

  it("validates xcom keys and requires a direct upstream node", () => {
    expect(
      issueFields("short_circuit", {
        mode: "xcom",
        upstream_node_id: "up",
        key: "bad key",
        comparator: "equals",
        value: "1",
      }).map((issue) => issue.message),
    ).toEqual([
      "XCom key is invalid.",
      "Upstream node must be a direct upstream node.",
    ]);
    const gunit = node("short_circuit", {
      mode: "xcom",
      upstream_node_id: "up",
      key: "rows",
      comparator: "gte",
      value: "1",
    });
    const edges: DagEdge[] = [{ source: "up", target: "n2" }];
    expect(
      nodeValidationIssues(gunit, edges).map((issue) => issue.field),
    ).toEqual([]);
    expect(
      nodeValidationIssues(gunit, []).map((issue) => issue.field),
    ).toEqual(["upstream_node_id"]);
  });
});

describe("file_import validation", () => {
  it("requires connection, source path, and a strict target table identifier", () => {
    expect(issueFields("file_import")).toEqual([
      { field: "data_source", tab: "config", message: "Data source is required." },
      { field: "source_path", tab: "config", message: "Source path is required." },
      { field: "target_table", tab: "config", message: "Target table is required." },
    ]);
    for (const target_table of [
      "orders; DROP TABLE x",
      "public.orders.extra",
      "1orders",
      "public.orders;--",
    ]) {
      expect(
        issueFields("file_import", {
          data_source: "warehouse",
          source_path: "orders.csv",
          target_table,
        }),
      ).toContainEqual({
        field: "target_table",
        tab: "config",
        message: "Target table must be a valid SQL identifier (optional schema.table).",
      });
    }
  });

  it("validates options, mapping JSON, and batch limits", () => {
    const fields = issueFields("file_import", {
      data_source: "warehouse",
      source_path: "orders.csv",
      target_table: "public.orders",
      file_format: "parquet",
      write_mode: "replace",
      delimiter: "||",
      encoding: " ",
      column_mapping: '{"id": "id); DROP TABLE x; --"}',
      batch_size: 1.5,
      max_rows: -1,
    }).map((issue) => issue.field);
    expect(fields).toEqual([
      "file_format",
      "write_mode",
      "delimiter",
      "encoding",
      "column_mapping",
      "batch_size",
      "max_rows",
    ]);
    expect(
      issueFields("file_import", {
        data_source: "warehouse",
        source_path: "orders.csv",
        target_table: "public.orders",
        column_mapping: "not json",
      }),
    ).toEqual([
      {
        field: "column_mapping",
        tab: "config",
        message: "Column mapping must be a JSON object.",
      },
    ]);
    expect(
      issueFields("file_import", {
        data_source: "warehouse",
        source_path: "orders.csv",
        target_table: "public.orders",
        column_mapping: '{"id": "same", "name": "SAME"}',
      }),
    ).toEqual([
      {
        field: "column_mapping",
        tab: "config",
        message: "Column mapping has duplicate columns.",
      },
    ]);
    expect(
      issueFields("file_import", {
        data_source: "warehouse",
        source_path: "{{ input.feed }}",
        target_table: "orders",
        file_format: "auto",
        delimiter: ",",
        encoding: "utf-8",
        write_mode: "truncate_insert",
        sheet_name: "Orders",
        column_mapping: '{"Order ID": "order_id"}',
        batch_size: 50000,
        max_rows: 0,
      }),
    ).toEqual([]);
  });
});

describe("file_compress validation", () => {
  it("requires source paths and output path", () => {
    expect(issueFields("file_compress")).toEqual([
      { field: "source_paths", tab: "config", message: "Source paths are required." },
      { field: "output_path", tab: "config", message: "Output path is required." },
    ]);
  });

  it("accepts valid compress and extract configs", () => {
    expect(
      issueFields("file_compress", {
        action: "compress",
        format: "zip",
        source_paths: "exports/*.xlsx, reports/a.csv\nnotes.txt",
        output_path: "archives/all.zip",
        overwrite: true,
      }),
    ).toEqual([]);
    expect(
      issueFields("file_compress", {
        action: "extract",
        format: "gzip",
        source_paths: "{{ xcom.pack.output_path }}",
        output_path: "restored/",
        overwrite: false,
      }),
    ).toEqual([]);
  });

  it("rejects invalid enums, traversal, globs for extract, and multiple extract sources", () => {
    const fields = issueFields("file_compress", {
      action: "unzip",
      format: "tar",
      source_paths: "../secret.txt",
      output_path: "/tmp/out.zip",
      overwrite: "yes",
    }).map((issue) => issue.field);
    expect(fields).toEqual([
      "action",
      "format",
      "overwrite",
      "source_paths",
      "output_path",
    ]);
    expect(
      issueFields("file_compress", {
        action: "extract",
        source_paths: "a.zip, b.zip",
        output_path: "out",
      }).map((issue) => issue.field),
    ).toEqual(["source_paths"]);
    expect(
      issueFields("file_compress", {
        action: "extract",
        source_paths: "*.zip",
        output_path: "out",
      }).map((issue) => issue.field),
    ).toEqual(["source_paths"]);
    expect(
      issueFields("file_compress", {
        action: "extract",
        source_paths: "a.zip",
        output_path: "../out",
      }).map((issue) => issue.field),
    ).toEqual(["output_path"]);
    expect(
      issueFields("file_compress", {
        action: "compress",
        source_paths: "a.txt",
        output_path: "out.zip/",
      }).map((issue) => issue.field),
    ).toEqual(["output_path"]);
  });
});
