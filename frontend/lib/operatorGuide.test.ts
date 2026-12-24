import { describe, expect, it } from "vitest";

import contract from "@/lib/operatorCatalogContract.json";
import { OPERATORS, type NodeOperator } from "@/lib/dagDefinition";
import { supportsPassOutput } from "@/lib/operatorHelp";
import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";
import {
  ADVANCED_SETTINGS_GUIDE,
  GLOBAL_GUIDE_SECTIONS,
  GUIDE_CATEGORIES,
  OPERATOR_GUIDE,
  PLACEHOLDERS_GUIDE,
  TRIGGER_RULES_GUIDE,
  buildPluginGuide,
  guideForOperator,
  operatorsByCategory,
  operatorGuideHref,
  searchOperatorGuide,
  xcomUsageHint,
} from "@/lib/operatorGuide";
import { TRIGGER_RULES } from "@/lib/triggerRule";

const ALL_OPERATORS: NodeOperator[] = ["start", ...OPERATORS];
const CATEGORY_IDS = new Set(GUIDE_CATEGORIES.map((category) => category.id));

function entryText(entry: (typeof OPERATOR_GUIDE)[NodeOperator]): string {
  return JSON.stringify(entry);
}

describe("operator guide coverage", () => {
  it("covers all 23 built-in operators plus start with no extra keys", () => {
    expect(Object.keys(OPERATOR_GUIDE).sort()).toEqual([...ALL_OPERATORS].sort());
    expect(ALL_OPERATORS).toHaveLength(24);
  });

  it("gives every operator a complete guide with summary, parameter help, examples and rules", () => {
    for (const id of ALL_OPERATORS) {
      const entry = OPERATOR_GUIDE[id];
      expect(entry.id).toBe(id);
      expect(entry.label.trim()).not.toBe("");
      expect(entry.summary.trim().length).toBeGreaterThan(20);
      expect(CATEGORY_IDS.has(entry.category)).toBe(true);
      expect(entry.examples.length + entry.rules.length).toBeGreaterThan(0);
      expect(entry.advancedNotes.length).toBeGreaterThan(0);
      for (const example of entry.examples) {
        expect(example.title.trim()).not.toBe("");
        expect(example.code.trim()).not.toBe("");
      }
      for (const rule of entry.rules) {
        expect(rule.title.trim()).not.toBe("");
        expect(rule.body.trim()).not.toBe("");
      }
      for (const param of entry.params) {
        expect(param.name.trim()).not.toBe("");
        expect(param.summary.trim().length).toBeGreaterThan(4);
      }
      for (const note of entry.advancedNotes) {
        expect(note.trim()).not.toBe("");
      }
    }
  });

  it("documents every parameter in the shared backend contract snapshot", () => {
    for (const operator of contract.operators) {
      const guide = OPERATOR_GUIDE[operator.id as NodeOperator];
      expect(guide, operator.id).toBeTruthy();
      const names = new Set(guide.params.map((param) => param.name));
      for (const param of operator.params) {
        expect(names.has(param.name), `${operator.id}.${param.name}`).toBe(true);
      }
    }
  });

  it("documents the extra inspector fields that are not in the scalar contract", () => {
    const names = (id: NodeOperator) => new Set(OPERATOR_GUIDE[id].params.map((param) => param.name));
    expect(names("python_sensor").has("poke_interval_seconds")).toBe(true);
    expect(names("sftp_sensor").has("poke_interval_seconds")).toBe(true);
    expect(names("sftp_sensor").has("require_stable")).toBe(true);
    expect(names("sftp_sensor").has("soft_fail")).toBe(true);
    expect(names("external_task_sensor").has("external_run_id")).toBe(true);
    expect(names("external_task_sensor").has("allowed_states")).toBe(true);
    expect(names("external_task_sensor").has("failed_states")).toBe(true);
    expect(names("trigger_task").has("inputs")).toBe(true);
    expect(names("trigger_task").has("wait_for_completion")).toBe(true);
    expect(names("trigger_task").has("on_conflict")).toBe(true);
    expect(names("trigger_task").has("propagate_failure")).toBe(true);
    expect(names("http").has("headers")).toBe(true);
    expect(names("http_sensor").has("headers")).toBe(true);
    expect(names("http_sensor").has("request_timeout_seconds")).toBe(true);
    expect(names("python").has("args")).toBe(true);
    expect(names("sql_export").has("sheets")).toBe(true);
    expect(names("timedelta").has("soft_fail")).toBe(true);
    for (const id of ["bash", "python", "python_branch", "python_sensor"] as const) {
      const text = entryText(OPERATOR_GUIDE[id]);
      expect(text, id).toContain("env");
      expect(text, id).toContain("keep_working_directory");
    }
  });

  it("keeps XCom support aligned with the operator helper and the shared guide", () => {
    for (const id of OPERATORS) {
      expect(OPERATOR_GUIDE[id].xcom.supported, id).toBe(supportsPassOutput(id));
    }
    expect(OPERATOR_GUIDE.start.xcom.supported).toBe(false);
    expect(OPERATOR_GUIDE.timedelta.xcom.supported).toBe(true);
    expect(OPERATOR_GUIDE.timedelta.xcom.keys).toEqual([]);
    expect(OPERATOR_GUIDE["send_email"].xcom.supported).toBe(false);
    expect(OPERATOR_GUIDE["sql_branch"].xcom.supported).toBe(false);
  });

  it("groups all operators into the seven categories in display order", () => {
    const counts = Object.fromEntries(
      GUIDE_CATEGORIES.map((category) => [category.id, operatorsByCategory(category.id).length]),
    );
    expect(counts).toEqual({
      control: 5,
      script: 3,
      sql: 5,
      files: 1,
      network: 3,
      sensors: 6,
      notification: 1,
    });
    expect(GUIDE_CATEGORIES.map((category) => category.id)).toEqual([
      "control",
      "script",
      "sql",
      "files",
      "network",
      "sensors",
      "notification",
    ]);
    expect(GUIDE_CATEGORIES.find((category) => category.id === "files")?.label).toBe("Files");
    expect(operatorsByCategory().map((entry) => entry.id)).toContain("start");
    expect(operatorsByCategory("sql").map((entry) => entry.id)).toEqual([
      "sql_execute",
      "sql_check",
      "sql_branch",
      "sql_export",
      "file_import",
    ]);
    expect(operatorsByCategory("files").map((entry) => entry.id)).toEqual(["file_compress"]);
  });
});

describe("operator guide accuracy notes", () => {
  it("documents the real XCom protocol and limits", () => {
    const advanced = JSON.stringify(ADVANCED_SETTINGS_GUIDE);
    expect(advanced).toContain("XCOM ");
    expect(advanced).toContain("4096");
    expect(advanced).toContain("32 keys");
    expect(advanced).toContain("NaN");
    expect(advanced).toContain("Infinity");
    expect(advanced).toContain("not a colon");
    const advancedExamples = ADVANCED_SETTINGS_GUIDE.topics
      .map((topic) => topic.example?.code ?? "")
      .join("\n");
    expect(advancedExamples).toContain('XCOM {"rows": 42, "file": "report.csv"}');
    expect(advanced).toContain("max_retries");
    expect(advanced).toContain("0..5");
    expect(advanced).toContain("retry_delay_seconds");
    expect(advanced).toContain("retry_exponential_backoff");
    expect(advanced).toContain("NODE_DEFAULT_RETRY_DELAY_SECONDS");
    expect(advanced).toContain("NODE_RETRY_MAX_DELAY_SECONDS");
    expect(advanced).toContain("retry_backoff");
    expect(advanced).toContain("rescheduled");
    expect(advanced).toContain("debug and try-run");
    expect(advanced).toContain("OPERATOR_TIMEOUT_MAX_SECONDS");
    expect(advanced).toContain("86400");
    expect(advanced).toContain("keep_working_directory");
    expect(advanced).toContain("sweep");
  });

  it("documents the real reschedule sensor and timeout semantics", () => {
    const advanced = JSON.stringify(ADVANCED_SETTINGS_GUIDE);
    expect(advanced).toContain("first_started_at");
    expect(advanced).toContain("total wait");
    expect(advanced).toContain("soft_fail");
    expect(advanced).toContain("cancelled");
    expect(advanced).toContain("never restarts it");
    expect(advanced).toContain("not retried");
    for (const id of [
      "timedelta",
      "http_sensor",
      "sftp_sensor",
      "sql_sensor",
      "external_task_sensor",
      "python_sensor",
    ] as const) {
      const text = entryText(OPERATOR_GUIDE[id]);
      expect(text, id).toContain("timeout_seconds");
      expect(text, id.toLowerCase()).toContain("soft_fail");
      expect(text, id).toContain("Test this node");
    }
  });

  it("documents short_circuit modes, comparators, graceful skip, and XCom", () => {
    const text = entryText(OPERATOR_GUIDE.short_circuit);
    for (const expected of [
      "xcom",
      "template",
      "sql",
      "upstream_node_id",
      "comparator",
      "truthy",
      "equals",
      "not_equals",
      "gt",
      "gte",
      "lt",
      "lte",
      "contains",
      "non_empty",
      "selected_nodes = []",
      "all_done",
      "none_failed_min_one_success",
      "failure alert",
      "proceed",
      "Team Scope",
      "409",
      "SELECT INTO",
      "timeout_seconds",
      "No arbitrary Python",
      "inline control lane",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.short_circuit.category).toBe("control");
    expect(OPERATOR_GUIDE.short_circuit.kind).toBe("branch");
    expect(OPERATOR_GUIDE.short_circuit.xcom).toMatchObject({
      supported: true,
      keys: ["proceed"],
    });
    expect(supportsPassOutput("short_circuit")).toBe(true);
    expect(xcomUsageHint("short_circuit")?.lines.join(" ")).toContain("proceed");
    expect(searchOperatorGuide("Short Circuit").operators.map((hit) => hit.id)).toContain(
      "short_circuit",
    );
    expect(searchOperatorGuide("short_circuit").operators.map((hit) => hit.id)).toContain(
      "short_circuit",
    );
  });

  it("documents http_sensor matching modes, guards, bounds, and timeout", () => {
    const text = entryText(OPERATOR_GUIDE.http_sensor);
    for (const expected of [
      "status_only",
      "json_path_equals",
      "json_path",
      "expected_value",
      "regex",
      "pattern",
      "expected_status",
      "request_timeout_seconds",
      "poke_interval_seconds",
      "5 to 3600",
      "64 KiB",
      "4096",
      "512",
      "RE2",
      "linear time",
      "catastrophic backtracking",
      "Lookahead, lookbehind, and backreferences",
      "linear-time regex syntax",
      "base origin",
      "Private, loopback, link-local, and reserved addresses are refused",
      "Redirects are never followed",
      "rescheduled",
      "matched",
      "status_code",
      "body",
      "No soft_fail",
      "first_started_at",
      "Test this node",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.http_sensor.category).toBe("sensors");
    expect(OPERATOR_GUIDE.http_sensor.kind).toBe("sensor");
    expect(OPERATOR_GUIDE.http_sensor.xcom).toMatchObject({
      supported: true,
      keys: ["status_code", "body (bounded text)", "matched"],
    });
    expect(searchOperatorGuide("HTTP Sensor").operators.map((hit) => hit.id)).toContain(
      "http_sensor",
    );
  });

  it("documents trigger_task orchestration, guards, preview, and independent child lifecycle", () => {
    const text = entryText(OPERATOR_GUIDE.trigger_task);
    for (const expected of [
      "target_dag_id",
      "inputs",
      "wait_for_completion",
      "poke_interval_seconds",
      "on_conflict",
      "propagate_failure",
      "failed or cancelled",
      "active published version",
      "a task cannot trigger itself",
      "task.trigger or task.view",
      "task.trigger",
      "parent_run_id",
      "trigger_depth_exceeded",
      "trigger_depth",
      "debug/dry-run preview: would trigger task <name> (<id>)",
      "never queue a formal child run",
      "rescheduled",
      "child_run_id",
      "target_dag_id",
      "child_status",
      "independent lifecycles",
      "does not cancel",
      "never queues a duplicate",
      "5 to 3600",
      "15",
      "{{ ds }}",
      "{{ xcom.",
      "{{ var.",
      "{{ input.",
      "Test this node",
      "timeout_seconds",
      "first_started_at",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.trigger_task.category).toBe("control");
    expect(OPERATOR_GUIDE.trigger_task.xcom).toMatchObject({
      supported: true,
      keys: ["child_run_id", "target_dag_id", "child_status"],
    });
    expect(supportsPassOutput("trigger_task")).toBe(true);
    expect(searchOperatorGuide("trigger_task").operators.map((hit) => hit.id)).toContain(
      "trigger_task",
    );
    expect(searchOperatorGuide("propagate_failure").operators.map((hit) => hit.id)).toContain(
      "trigger_task",
    );
    expect(JSON.stringify(ADVANCED_SETTINGS_GUIDE)).toContain("Trigger Task → child_run_id");
    expect(JSON.stringify(PLACEHOLDERS_GUIDE)).toContain("Trigger Task");
  });

  it("documents external task sensor match modes and offset direction", () => {
    const text = entryText(OPERATOR_GUIDE.external_task_sensor);
    expect(text).toContain("aligned_schedule");
    expect(text).toContain("latest_within_window");
    expect(text).toContain("exact_run_id");
    expect(text).toContain("Negative values look into the past");
    expect(text).toContain("positive values look into the future");
    expect(text).toContain("tolerance_seconds");
    expect(text).toContain("allowed_states");
    expect(text).toContain("failed_states");
    expect(text).toContain("rescheduled");
    expect(text).toContain("NODE_LEVEL_CONCURRENCY=1");
    expect(text).toContain("NODE_LEVEL_CONCURRENCY=0");
    expect(text).toContain("at least two live workers");
    expect(text).toContain("fails fast");
  });

  it("documents SQL options, fetch XCom keys and export hand-off", () => {
    const execute = entryText(OPERATOR_GUIDE.sql_execute);
    expect(execute).toContain("allow_multi_statement");
    expect(execute).toContain("autocommit");
    expect(execute).toContain("mutually exclusive");
    expect(execute).toContain("scalar");
    expect(execute).toContain("first_row");

    const check = entryText(OPERATOR_GUIDE.sql_check);
    expect(check).toContain("truthy");
    expect(check).toContain("row_exists");

    const branch = entryText(OPERATOR_GUIDE.sql_branch);
    expect(branch).toContain("boolean");
    expect(branch).toContain("node_id");
    expect(branch).toContain("true and false");

    const exportText = entryText(OPERATOR_GUIDE.sql_export);
    expect(exportText).toContain("output_path");
    expect(exportText).toContain("export-<attempt_id>");
    expect(exportText).toContain("SFTP");
    expect(exportText).toContain("body_file");
    expect(exportText).toContain("attachments");
    expect(exportText).toContain("Artifacts");
    expect(exportText).toContain("/runs/:id");
    expect(exportText).toContain("RUN_HISTORY_RETENTION_DAYS");
  });

  it("documents file_import paths, validation, transaction rollback, and XCom", () => {
    const text = entryText(OPERATOR_GUIDE.file_import);
    for (const expected of [
      "data_source",
      "source_path",
      "file_format",
      "sheet_name",
      "delimiter",
      "encoding",
      "target_table",
      "write_mode",
      "column_mapping",
      "batch_size",
      "max_rows",
      "append",
      "truncate_insert",
      "max_rows",
      "10000",
      "xcom.export.output_path",
      "input.",
      "pinned",
      "symlink",
      "64 MiB",
      "parameterized",
      "rolls back",
      "Team Scope",
      "409",
      "rows_imported",
      "target_table",
      "source_path",
      "CREATE TABLE",
      "UPSERT",
      "No Environment block",
      "dry-run",
      "ctx.preview",
      "rolled back",
      "preview only",
      "never committed",
      "validated row count",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.file_import.category).toBe("sql");
    expect(OPERATOR_GUIDE.file_import.kind).toBe("standard");
    expect(OPERATOR_GUIDE.file_import.xcom).toMatchObject({
      supported: true,
      keys: ["rows_imported", "target_table", "source_path"],
    });
    expect(supportsPassOutput("file_import")).toBe(true);
    expect(xcomUsageHint("file_import")?.lines.join(" ")).toContain("rows_imported");
    expect(searchOperatorGuide("File Import").operators.map((hit) => hit.id)).toContain(
      "file_import",
    );
    expect(xcomUsageHint("file_import")?.lines.length).toBeLessThanOrEqual(2);
    expect(xcomUsageHint("file_import")?.lines.length).toBeGreaterThan(0);
  });

  it("documents file_compress actions, path guards, Zip Slip and Zip Bomb limits, and XCom", () => {
    const text = entryText(OPERATOR_GUIDE.file_compress);
    for (const expected of [
      "action",
      "format",
      "source_paths",
      "output_path",
      "overwrite",
      "compress",
      "extract",
      "zip",
      "gzip",
      "Zip Slip",
      "Zip Bomb",
      "symlink",
      "OPERATOR_MAX_ARCHIVE_BYTES",
      "OPERATOR_MAX_ARCHIVE_FILES",
      "500 MiB",
      "1000",
      "xcom.",
      "file_import",
      "sftp",
      "Artifacts",
      "/runs/:id",
      "output_path",
      "file_count",
      "size_bytes",
      "files",
      "No Environment block",
      "dry-run",
      "RUN_HISTORY_RETENTION_DAYS",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.file_compress.category).toBe("files");
    expect(OPERATOR_GUIDE.file_compress.kind).toBe("standard");
    expect(OPERATOR_GUIDE.file_compress.xcom).toMatchObject({
      supported: true,
      keys: ["output_path", "file_count", "size_bytes", "files (JSON text)"],
    });
    expect(supportsPassOutput("file_compress")).toBe(true);
    expect(xcomUsageHint("file_compress")?.lines.join(" ")).toContain("output_path");
    expect(xcomUsageHint("file_compress")?.lines.join(" ")).toContain("file_count");
    expect(xcomUsageHint("file_compress")?.lines.join(" ")).toContain("size_bytes");
    expect(xcomUsageHint("file_compress")?.lines.join(" ")).toContain("files");
    expect(searchOperatorGuide("File Compress").operators.map((hit) => hit.id)).toContain(
      "file_compress",
    );
    expect(xcomUsageHint("file_compress")?.lines.length).toBeLessThanOrEqual(2);
    expect(xcomUsageHint("file_compress")?.lines.length).toBeGreaterThan(0);
  });

  it("documents TASKOPS_RUN_DIR and the run Artifacts tab", () => {
    const bashText = entryText(OPERATOR_GUIDE.bash);
    expect(bashText).toContain("TASKOPS_RUN_DIR");
    expect(bashText).toContain("/runs/:id");
    expect(bashText).toContain("Artifacts");
    expect(bashText).toContain("RUN_HISTORY_RETENTION_DAYS");
    const placeholders = entryText(OPERATOR_GUIDE.python);
    expect(placeholders).toContain("TASKOPS_RUN_DIR");
    expect(placeholders).toContain("run_dir");
  });

  it("documents centralized Variables precedence and taskops.variable()", () => {
    const placeholders = JSON.stringify(PLACEHOLDERS_GUIDE);
    expect(placeholders).toContain("centralized Variable");
    expect(placeholders).toContain("Task-local variables");
    expect(placeholders).toContain("Global centralized Variable");
    expect(placeholders).toContain("taskops.variable(");
    expect(placeholders).toContain("KeyError");
    expect(placeholders).toContain("***");
    const python = entryText(OPERATOR_GUIDE.python);
    expect(python).toContain("taskops.variable(");
    expect(python).toContain("centralized Variable");
  });

  it("documents built-in date and run macros and their determinism rules", () => {
    const placeholders = JSON.stringify(PLACEHOLDERS_GUIDE);
    for (const macro of [
      "{{ ds }}",
      "{{ ds_nodash }}",
      "{{ yesterday_ds }}",
      "{{ yesterday_ds_nodash }}",
      "{{ tomorrow_ds }}",
      "{{ tomorrow_ds_nodash }}",
      "{{ ts }}",
      "{{ ts_nodash }}",
      "{{ run.id }}",
      "{{ run.dag_id }}",
      "{{ run.dag_name }}",
      "{{ run.trigger_type }}",
      "{{ run.logical_date }}",
      "{{ run.timezone }}",
    ]) {
      expect(placeholders, macro).toContain(macro);
    }
    const syntax = PLACEHOLDERS_GUIDE.syntaxRows.map((row) => row.syntax);
    for (const macro of [
      "{{ ds }}",
      "{{ ds_nodash }}",
      "{{ yesterday_ds }}",
      "{{ yesterday_ds_nodash }}",
      "{{ tomorrow_ds }}",
      "{{ tomorrow_ds_nodash }}",
      "{{ ts }}",
      "{{ ts_nodash }}",
      "{{ run.id }}",
      "{{ run.dag_id }}",
      "{{ run.dag_name }}",
      "{{ run.trigger_type }}",
      "{{ run.logical_date }}",
      "{{ run.timezone }}",
    ]) {
      expect(syntax, macro).toContain(macro);
    }
    expect(placeholders).toContain("run.scheduled_for");
    expect(placeholders).toContain("run.created_at");
    expect(placeholders).toContain("Asia/Macau");
    expect(placeholders).toContain("Clear re-runs");
    expect(placeholders).toContain("YYYYMMDDTHHMMSS");
    expect(placeholders).toContain("Timezone-aware ISO-8601");
    expect(placeholders).toContain("unknown run macro: run.unknown");
    expect(placeholders).toContain("macro cannot be used in sql: run.dag_name");
    expect(placeholders).toContain("no arbitrary Jinja2");
    const python = entryText(OPERATOR_GUIDE.python);
    for (const key of [
      "ds",
      "ds_nodash",
      "yesterday_ds",
      "tomorrow_ds",
      "ts",
      "logical_date",
      "timezone",
    ]) {
      expect(python, key).toContain(key);
    }
    expect(searchOperatorGuide("yesterday_ds").sections.map((hit) => hit.section)).toContain(
      "placeholders",
    );
    expect(searchOperatorGuide("run.timezone").sections.map((hit) => hit.section)).toContain(
      "placeholders",
    );
  });

  it("uses the singular input placeholder syntax and real Wait timezone default", () => {
    const placeholders = JSON.stringify(PLACEHOLDERS_GUIDE);
    expect(placeholders).toContain("{{ input.<name> }}");
    expect(placeholders).toContain("{{ var.<name> }}");
    expect(placeholders).toContain("{{ xcom.<node_id>.<key> }}");
    expect(placeholders).toContain("{{ inputs.name }}");
    expect(placeholders).toContain("xcom missing");
    expect(placeholders).toContain("direct");
    const wait = entryText(OPERATOR_GUIDE.timedelta);
    expect(wait).toContain("Defaults to UTC");
    expect(wait).not.toContain("default Asia/Macau");
    expect(wait).toContain("relative_schedule");
    expect(wait).toContain("target_time");
  });

  it("covers all trigger rules including branch joins and soft_fail", () => {
    expect(TRIGGER_RULES_GUIDE.rules.map((row) => row.rule)).toEqual([...TRIGGER_RULES]);
    const text = JSON.stringify(TRIGGER_RULES_GUIDE);
    for (const rule of TRIGGER_RULES) expect(text).toContain(rule);
    expect(text).toContain("soft_fail");
    expect(text).toContain("branch join");
    expect(text).toContain("all_done");
    expect(text).toContain("cleanup");
    expect(GLOBAL_GUIDE_SECTIONS.map((section) => section.id)).toEqual([
      "advanced",
      "placeholders",
      "trigger-rules",
    ]);
  });
});

describe("operator XCom usage hints", () => {
  it("returns operator-specific instructions for every operator with the XCom switch", () => {
    for (const id of OPERATORS) {
      const hint = xcomUsageHint(id);
      if (!supportsPassOutput(id)) {
        expect(hint, id).toBeNull();
        continue;
      }
      expect(hint, id).not.toBeNull();
      expect(hint!.lines.length, id).toBeGreaterThan(0);
      expect(hint!.lines.length, id).toBeLessThanOrEqual(2);
      for (const line of hint!.lines) expect(line.trim().length, id).toBeGreaterThan(8);
    }
    expect(xcomUsageHint("start")).toBeNull();
  });

  it("explains bash/ssh stdout, python helpers, SQL fetch modes, and auto-published keys", () => {
    const bash = xcomUsageHint("bash");
    expect(bash?.lines.join(" ")).toContain("stdout line starting with");
    expect(bash?.lines.join(" ")).toContain("echo and printf");
    expect(bash?.example).toContain('echo \'XCOM {"key": "value"}\'');
    expect(bash?.example).toContain("printf");
    expect(xcomUsageHint("ssh")?.example).toBe(bash?.example);

    const python = xcomUsageHint("python");
    expect(python?.lines.join(" ")).toContain("taskops.push_xcom");
    expect(python?.example).toContain("print('XCOM");
    expect(xcomUsageHint("python_branch")?.lines.join(" ")).toContain("BRANCH");

    const sqlExecute = xcomUsageHint("sql_execute");
    expect(sqlExecute?.lines.join(" ")).toContain("fetch_mode");
    expect(sqlExecute?.lines.join(" ")).toContain("scalar");
    expect(sqlExecute?.lines.join(" ")).toContain("first_row");

    const expectKeys = (id: string, keys: string[]) => {
      const text = xcomUsageHint(id)?.lines.join(" ") ?? "";
      for (const key of keys) expect(text, `${id}.${key}`).toContain(key);
    };
    expectKeys("http", ["output_path", "status_code", "headers"]);
    expectKeys("http_sensor", ["status_code", "body", "matched"]);
    expectKeys("sql_export", ["row_count", "format", "output_path", "byte_size", "sheets"]);
    expectKeys("file_import", ["rows_imported", "target_table", "source_path"]);
    expectKeys("file_compress", ["output_path", "file_count", "size_bytes", "files"]);
    expectKeys("sftp", ["local_path", "remote_path", "byte_size", "direction"]);
    expectKeys("trigger_task", ["child_run_id", "target_dag_id", "child_status"]);
    expectKeys("sql_check", ["passed", "check_mode", "first_row"]);
    expectKeys("sftp_sensor", ["matched_path", "host"]);
    expectKeys("sql_sensor", ["first_row", "success_condition"]);
    expectKeys("external_task_sensor", [
      "external_run_id",
      "external_status",
      "external_node_id",
    ]);
    expectKeys("python_sensor", ["ready", "result_type", "result"]);
    expect(xcomUsageHint("timedelta")?.lines.join(" ")).toContain("publishes no XCom keys");
    expect(xcomUsageHint("example_echo")?.lines.join(" ")).toContain("taskops.push_xcom");
  });

  it("documents that bash and ssh accept any stdout line starting with XCOM via echo or printf", () => {
    const bash = entryText(OPERATOR_GUIDE.bash);
    expect(bash).toContain("Any stdout line counts");
    expect(bash).toContain("echo or printf");
    expect(bash).toContain("printf is not required");
    const ssh = entryText(OPERATOR_GUIDE.ssh);
    expect(ssh).toContain("echo or printf");
    expect(ssh).toContain("printf is not required");
    expect(JSON.stringify(ADVANCED_SETTINGS_GUIDE)).toContain("printf is not required");
  });
});

describe("operator guide search", () => {
  it("returns nothing for an empty query", () => {
    expect(searchOperatorGuide("   ")).toEqual({ query: "", operators: [], sections: [] });
  });

  it("finds operators and sections by the key ops keywords", () => {
    const xcom = searchOperatorGuide("XCOM");
    expect(xcom.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining(["bash", "python", "sql_execute", "sql_export", "http"]),
    );
    expect(xcom.sections.map((hit) => hit.section)).toContain("advanced");
    expect(xcom.sections.map((hit) => hit.section)).toContain("placeholders");
    for (const hit of xcom.operators) expect(hit.snippet.toLowerCase()).toContain("xcom");

    const softFail = searchOperatorGuide("soft_fail");
    expect(softFail.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        "timedelta",
        "sftp_sensor",
        "sql_sensor",
        "external_task_sensor",
        "python_sensor",
      ]),
    );
    expect(softFail.sections.map((hit) => hit.section)).toContain("trigger-rules");

    const autocommit = searchOperatorGuide("autocommit");
    expect(autocommit.operators.map((hit) => hit.id)).toEqual(["sql_execute"]);
    expect(autocommit.operators[0]?.snippet.toLowerCase()).toContain("autocommit");

    const keep = searchOperatorGuide("keep_working_directory");
    expect(keep.sections.map((hit) => hit.section)).toContain("advanced");
    expect(keep.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining(["bash", "python", "python_branch", "python_sensor"]),
    );

    const offset = searchOperatorGuide("offset_seconds");
    expect(offset.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining(["timedelta", "external_task_sensor"]),
    );
  });

  it("searches operator labels, parameter names, and is case-insensitive", () => {
    expect(searchOperatorGuide("sftp sensor").operators.map((hit) => hit.id)).toContain(
      "sftp_sensor",
    );
    expect(searchOperatorGuide("FILENAME_PREFIX").operators.map((hit) => hit.id)).toEqual([
      "sql_export",
    ]);
    expect(searchOperatorGuide("qzxv unmatched")).toEqual({
      query: "qzxv unmatched",
      operators: [],
      sections: [],
    });
  });

  it("matches multiple tokens across an entry and reports snippets without newlines", () => {
    const results = searchOperatorGuide("sql export output_path");
    expect(results.operators.map((hit) => hit.id)).toContain("sql_export");
    for (const hit of results.operators) expect(hit.snippet).not.toContain("\n");
  });

  it("returns empty results for a query with no match", () => {
    const results = searchOperatorGuide("zzzz-not-a-keyword");
    expect(results.operators).toEqual([]);
    expect(results.sections).toEqual([]);
  });
});

describe("custom plugin guide fallback", () => {
  const plugin: OperatorCatalogEntry = {
    id: "plugin_echo",
    label: "Plugin Echo",
    category: "Custom",
    description: "Echoes a message and publishes the row count.",
    icon: "",
    kind: "standard",
    builtin: false,
    params: [
      {
        name: "message",
        label: "Message",
        type: "text",
        required: true,
        default: "",
        options: [],
        connectionKind: null,
        templateable: true,
        description: "Message to echo.",
      },
      {
        name: "count",
        label: "Count",
        type: "number",
        required: false,
        default: 1,
        options: [],
        connectionKind: null,
        templateable: false,
        description: "",
      },
      {
        name: "mode",
        label: "Mode",
        type: "select",
        required: false,
        default: "safe",
        options: ["safe", "fast"],
        connectionKind: null,
        templateable: false,
        description: "Execution mode.",
      },
    ],
  };

  it("builds a guide from the plugin manifest description and parameters", () => {
    const guide = buildPluginGuide(plugin);
    expect(guide.id).toBe("plugin_echo");
    expect(guide.label).toBe("Plugin Echo");
    expect(guide.builtin).toBe(false);
    expect(guide.summary).toContain("Echoes a message and publishes the row count.");
    expect(guide.params.map((param) => param.name)).toEqual(["message", "count", "mode"]);
    expect(guide.params[0].summary).toBe("Message to echo.");
    expect(guide.params[1].summary).toContain("Count");
    expect(guide.params[2].summary).toBe("Execution mode.");
    expect(guide.templateFields).toEqual(["message"]);
    expect(guide.examples.length).toBeGreaterThan(0);
    expect(guide.rules.length).toBeGreaterThan(0);
    expect(guide.advancedNotes.join(" ")).toContain("XCom");
    expect(guide.xcom.supported).toBe(true);
    expect(entryTextFromGuide(guide)).toContain("XCOM");
  });

  it("adds sensor plugin notes for kind sensor", () => {
    const sensor = buildPluginGuide({ ...plugin, id: "plugin_wait", kind: "sensor" });
    expect(sensor.kind).toBe("sensor");
    expect(sensor.summary).toContain("poke(context)");
    expect(sensor.rules.map((rule) => rule.title).join(" ")).toContain("Plugin manifest");
    expect(sensor.advancedNotes.join(" ")).toContain("soft_fail");
    expect(sensor.examples.some((example) => example.code.includes("def poke"))).toBe(true);
  });

  it("degrades gracefully for a removed plugin instead of throwing", () => {
    const missing = buildPluginGuide(null);
    expect(missing.builtin).toBe(false);
    expect(missing.summary).toContain("not loaded");
    expect(missing.summary).toContain("removed");
    expect(missing.params).toEqual([]);
    expect(missing.rules.length).toBeGreaterThan(0);
    expect(missing.examples.length).toBeGreaterThan(0);
    expect(missing.advancedNotes.join(" ")).toContain("Generic");
    expect(missing.xcom.note).toContain("Share output");
    expect(guideForOperator("removed_plugin_x", null)?.summary).toContain("not loaded");
    expect(guideForOperator("plugin_echo", plugin)?.label).toBe("Plugin Echo");
    expect(guideForOperator("sql_execute", null)?.builtin).toBe(true);
    expect(guideForOperator(null)).toBeNull();
  });

  it("builds encoded operator deep links", () => {
    expect(operatorGuideHref("sql_execute")).toBe("/operator-guide?operator=sql_execute");
    expect(operatorGuideHref(null)).toBe("/operator-guide");
    expect(operatorGuideHref("a b")).toBe("/operator-guide?operator=a%20b");
  });
});

function entryTextFromGuide(guide: ReturnType<typeof buildPluginGuide>): string {
  return JSON.stringify(guide);
}

describe("operator guide environment override accuracy", () => {
  it("documents that TASKOPS_CONTEXT_JSON cannot be overridden while XCOM and downstream ids can", () => {
    const text = entryText(OPERATOR_GUIDE.python);
    expect(text).toContain("TASKOPS_CONTEXT_JSON is always injected after node env and cannot be overridden");
    expect(text).toContain("Node env can override TASKOPS_XCOM_JSON and TASKOPS_DOWNSTREAM_IDS");
    expect(text).not.toContain("an explicit env value can override an injected one");
    for (const id of ["python_branch", "python_sensor"] as const) {
      const childText = entryText(OPERATOR_GUIDE[id]);
      expect(childText).not.toContain("an explicit env value can override an injected one");
    }
  });
});

describe("operator guide search with custom plugins", () => {
  const plugin: OperatorCatalogEntry = {
    id: "example_echo",
    label: "Example Echo",
    category: "Examples",
    description: "Echoes its parameters into XCom. Safe, side-effect free.",
    icon: "Sparkles",
    kind: "standard",
    builtin: false,
    params: [
      {
        name: "message",
        label: "Message",
        type: "string",
        required: true,
        default: "hello",
        options: [],
        connectionKind: null,
        templateable: true,
        description: "A short one-line value.",
      },
    ],
  };

  it("keeps the one-argument call backwards compatible", () => {
    expect(searchOperatorGuide("example_echo").operators).toEqual([]);
  });

  it("indexes loaded non-builtin plugin metadata and labels hits", () => {
    const byId = searchOperatorGuide("example_echo", [plugin]);
    expect(byId.operators.map((hit) => hit.id)).toEqual(["example_echo"]);
    expect(byId.operators[0]).toMatchObject({
      id: "example_echo",
      label: "Example Echo",
      category: "Custom plugin",
    });
    expect(byId.operators[0]?.snippet).toContain("example_echo");

    const byParam = searchOperatorGuide("message", [plugin]);
    expect(byParam.operators.map((hit) => hit.id)).toContain("example_echo");

    const byDescription = searchOperatorGuide("side-effect", [plugin]);
    expect(byDescription.operators.map((hit) => hit.id)).toEqual(["example_echo"]);
  });

  it("excludes built-in entries and deduplicates plugin ids", () => {
    const builtinEntry: OperatorCatalogEntry = {
      ...plugin,
      id: "bash",
      label: "Bash",
      builtin: true,
    };
    const results = searchOperatorGuide("bash", [builtinEntry, { ...plugin, id: "bash", builtin: false }]);
    expect(results.operators.map((hit) => hit.id)).toContain("bash");
    expect(results.operators.filter((hit) => hit.category === "Custom plugin")).toEqual([]);
    expect(results.operators.filter((hit) => hit.id === "bash")).toHaveLength(1);

    const duplicate = searchOperatorGuide("example_echo", [plugin, { ...plugin, label: "Example Echo Copy" }]);
    expect(duplicate.operators).toHaveLength(1);
    expect(duplicate.operators[0]?.label).toBe("Example Echo");
  });
});
