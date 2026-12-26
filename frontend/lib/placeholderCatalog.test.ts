import { describe, expect, it } from "vitest";
import { readVariables } from "@/lib/runInputs";
import {
  BUILTIN_MACROS,
  OPERATOR_XCOM_KEYS,
  buildPlaceholderCatalog,
  mergeScopedVariables,
  variableScopeBadgeLabel,
  xcomKeysForOperator,
} from "./placeholderCatalog";

describe("mergeScopedVariables", () => {
  it("applies Task > Team (lowest team_id) > Global precedence without leaking values", () => {
    const merged = mergeScopedVariables(
      [{ name: "API_URL" }, { name: "TASK_ONLY" }],
      [
        {
          key: "API_URL",
          team_id: 2,
          team_name: "Beta",
          is_secret: false,
          description: "beta override",
        },
        {
          key: "API_URL",
          team_id: null,
          team_name: null,
          is_secret: false,
          description: "global fallback",
        },
        {
          key: "TEAM_SECRET",
          team_id: 5,
          team_name: "Zeta",
          is_secret: true,
          description: "zeta secret",
        },
        {
          key: "TEAM_SECRET",
          team_id: 2,
          team_name: "Alpha",
          is_secret: true,
          description: "alpha secret",
        },
        {
          key: "GLOBAL_ENV",
          team_id: null,
          team_name: null,
          is_secret: false,
          description: "prod",
        },
      ],
    );

    expect(merged).toEqual([
      {
        name: "API_URL",
        scope: "task",
        teamId: null,
        teamName: null,
        isSecret: false,
        description: "",
      },
      {
        name: "TASK_ONLY",
        scope: "task",
        teamId: null,
        teamName: null,
        isSecret: false,
        description: "",
      },
      {
        name: "TEAM_SECRET",
        scope: "team",
        teamId: 2,
        teamName: "Alpha",
        isSecret: true,
        description: "alpha secret",
      },
      {
        name: "GLOBAL_ENV",
        scope: "global",
        teamId: null,
        teamName: null,
        isSecret: false,
        description: "prod",
      },
    ]);
    expect(variableScopeBadgeLabel(merged[0]!)).toBe("Task");
    expect(variableScopeBadgeLabel(merged[2]!)).toBe("Team: Alpha");
    expect(variableScopeBadgeLabel(merged[3]!)).toBe("Global");
  });

  it("ignores invalid variable names", () => {
    const merged = mergeScopedVariables(
      [{ name: "123invalid" }, { name: "   " }, { name: "VALID_KEY" }],
      [{ key: "bad-key", team_id: null, team_name: null, is_secret: false }],
    );
    expect(merged.map((item) => item.name)).toEqual(["VALID_KEY"]);
  });
});

describe("buildPlaceholderCatalog", () => {
  it("tags merged variable entries with scope, teamName, and isSecret", () => {
    const catalog = buildPlaceholderCatalog({
      nodeId: "n1",
      nodes: [
        { id: "start", data: { operator: "start", inputs: [{ name: "day" }] } },
        { id: "n1", data: { operator: "sql_execute" } },
      ],
      edges: [{ source: "start", target: "n1" }],
      variables: [{ name: "LOCAL_VAR" }],
      centralizedVariables: [
        { key: "LOCAL_VAR", team_id: null, team_name: null, is_secret: false },
        { key: "TEAM_TOKEN", team_id: 3, team_name: "Data", is_secret: true },
        { key: "SHARED_ENV", team_id: null, team_name: null, is_secret: false },
      ],
    });

    const vars = catalog.entries.filter((entry) => entry.kind === "variable");
    expect(vars).toEqual([
      { kind: "variable", name: "LOCAL_VAR", scope: "task", teamName: null, isSecret: false },
      { kind: "variable", name: "TEAM_TOKEN", scope: "team", teamName: "Data", isSecret: true },
      { kind: "variable", name: "SHARED_ENV", scope: "global", teamName: null, isSecret: false },
    ]);
  });

  it("emits built-in Date & Run macros, typed inputs, and operator-specific XCom keys", () => {
    const catalog = buildPlaceholderCatalog({
      nodeId: "email_1",
      nodes: [
        {
          id: "start",
          data: {
            operator: "start",
            inputs: [
              { name: "region", type: "string" },
              { name: "limit", type: "number" },
            ],
          },
        },
        { id: "exp_1", data: { operator: "sql_export", displayName: "Export Orders" } },
        { id: "zip_1", data: { operator: "file_compress" } },
        { id: "sql_1", data: { operator: "sql_execute" } },
        { id: "http_1", data: { operator: "http" } },
        { id: "sftp_1", data: { operator: "sftp" } },
        { id: "py_1", data: { operator: "python" } },
        { id: "email_1", data: { operator: "send_email" } },
      ],
      edges: [
        { source: "exp_1", target: "email_1" },
        { source: "zip_1", target: "email_1" },
        { source: "sql_1", target: "email_1" },
        { source: "http_1", target: "email_1" },
        { source: "sftp_1", target: "email_1" },
        { source: "py_1", target: "email_1" },
      ],
      variables: [],
    });

    const macros = catalog.entries.filter((entry) => entry.kind === "macro");
    expect(macros.map((m) => m.name)).toEqual(BUILTIN_MACROS.map((m) => m.name));
    expect(macros.map((m) => m.name)).toEqual(
      expect.arrayContaining([
        "ds",
        "ds_nodash",
        "yesterday_ds",
        "tomorrow_ds",
        "ts_nodash",
        "run.id",
        "run.dag_name",
      ]),
    );

    const inputs = catalog.entries.filter((entry) => entry.kind === "input");
    expect(inputs).toEqual([
      { kind: "input", name: "region", inputType: "string" },
      { kind: "input", name: "limit", inputType: "number" },
    ]);

    const xcom = catalog.entries.filter((entry) => entry.kind === "xcom");
    expect(xcom.find((e) => e.nodeId === "exp_1")?.suggestedKeys?.map((k) => k.key)).toEqual([
      "output_path",
      "row_count",
      "format",
      "byte_size",
      "sheets",
    ]);
    expect(xcom.find((e) => e.nodeId === "zip_1")?.suggestedKeys?.map((k) => k.key)).toEqual([
      "output_path",
      "file_count",
      "size_bytes",
      "files",
    ]);
    expect(xcom.find((e) => e.nodeId === "sql_1")?.suggestedKeys?.map((k) => k.key)).toEqual([
      "scalar",
      "first_row",
    ]);
    expect(xcom.find((e) => e.nodeId === "http_1")?.suggestedKeys?.map((k) => k.key)).toEqual([
      "output_path",
      "status_code",
      "headers",
    ]);
    expect(xcom.find((e) => e.nodeId === "sftp_1")?.suggestedKeys?.map((k) => k.key)).toEqual([
      "local_path",
      "remote_path",
      "byte_size",
      "direction",
    ]);
    expect(xcom.find((e) => e.nodeId === "py_1")?.suggestedKeys?.map((k) => k.key)).toEqual([
      "value",
    ]);
    expect(xcomKeysForOperator("custom_plugin")).toEqual([
      { key: "value", description: "Custom key printed via XCOM JSON" },
    ]);
    expect(OPERATOR_XCOM_KEYS.sql_export?.map((k) => k.key)).toContain("output_path");
    expect(OPERATOR_XCOM_KEYS.sql_export?.map((k) => k.key)).toContain("sheets");
  });

  it("preserves task-level variable descriptions through readVariables and buildPlaceholderCatalog", () => {
    const parsedVars = readVariables([
      { name: "REPORT_TAG", value: "daily", description: "Tag added to report filenames" },
    ]);
    expect(parsedVars).toEqual([
      { name: "REPORT_TAG", value: "daily", description: "Tag added to report filenames" },
    ]);
    const catalog = buildPlaceholderCatalog({
      nodeId: "n1",
      nodes: [{ id: "n1", data: { operator: "bash" } }],
      edges: [],
      variables: parsedVars,
    });
    const entry = catalog.entries.find(
      (item) => item.kind === "variable" && item.name === "REPORT_TAG",
    );
    expect(entry).toEqual({
      kind: "variable",
      name: "REPORT_TAG",
      scope: "task",
      teamName: null,
      isSecret: false,
      description: "Tag added to report filenames",
    });
  });

  it("never attaches secret variable values to catalog entries", () => {
    const catalog = buildPlaceholderCatalog({
      nodeId: "n1",
      nodes: [{ id: "n1", data: { operator: "bash" } }],
      edges: [],
      variables: [],
      centralizedVariables: [
        {
          key: "API_SECRET",
          team_id: null,
          team_name: null,
          is_secret: true,
          description: "Top secret",
          ...({ value: "SUPER_SECRET_SHOULD_NOT_LEAK" } as object),
        },
      ],
    });
    expect(JSON.stringify(catalog.entries)).not.toContain("SUPER_SECRET_SHOULD_NOT_LEAK");
  });
});
