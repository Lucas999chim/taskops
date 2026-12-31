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

  it("gives every operator a concise plain-language summary, params, examples, and notes", () => {
    for (const id of ALL_OPERATORS) {
      const entry = OPERATOR_GUIDE[id];
      expect(entry.id).toBe(id);
      expect(entry.label.trim()).not.toBe("");
      expect(entry.summary.trim().length).toBeGreaterThan(20);
      expect(entry.summary.trim().split(/\s+/).length, `${id} summary word count`).toBeLessThanOrEqual(25);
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
      expect(text, id).toContain("Environment");
      expect(text, id).toContain("Keep working directory");
    }
  });

  it("keeps XCom support aligned with the operator helper and the shared guide", () => {
    for (const id of OPERATORS) {
      expect(OPERATOR_GUIDE[id].xcom.supported, id).toBe(supportsPassOutput(id));
    }
    expect(OPERATOR_GUIDE.start.xcom.supported).toBe(false);
    expect(OPERATOR_GUIDE.timedelta.xcom.supported).toBe(true);
    expect(OPERATOR_GUIDE.timedelta.xcom.keys).toEqual([]);
    expect(OPERATOR_GUIDE.send_email.xcom.supported).toBe(false);
    expect(OPERATOR_GUIDE.sql_branch.xcom.supported).toBe(false);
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

describe("operator guide plain-language hygiene", () => {
  it("contains zero internal backend identifiers, env var names, or stale Inputs drawer copy", () => {
    const allCopy = JSON.stringify({
      operators: OPERATOR_GUIDE,
      advanced: ADVANCED_SETTINGS_GUIDE,
      placeholders: PLACEHOLDERS_GUIDE,
      triggerRules: TRIGGER_RULES_GUIDE,
    });
    const forbidden = [
      "first_started_at",
      "failure_cause",
      "NODE_DEFAULT_TIMEOUT_SECONDS",
      "NODE_DEFAULT_MAX_RETRIES",
      "NODE_DEFAULT_RETRY_DELAY_SECONDS",
      "NODE_RETRY_MAX_DELAY_SECONDS",
      "OPERATOR_TIMEOUT_MAX_SECONDS",
      "OPERATOR_TIMEOUT_SECONDS",
      "OPERATOR_MAX_ARCHIVE_BYTES",
      "OPERATOR_MAX_ARCHIVE_FILES",
      "OPERATOR_WORKDIR_ROOT",
      "NODE_LEVEL_CONCURRENCY",
      "RUN_HISTORY_RETENTION_DAYS",
      "TASKOPS_PLUGINS_DIR",
      "_REDACT_MIN",
      "connection seat",
      "control lane",
      "scanned statement",
      "semantically skipped; the stored status is cancelled",
      "Inputs drawer",
    ];
    for (const term of forbidden) {
      expect(allCopy, `unexpected jargon: ${term}`).not.toContain(term);
    }
  });

  it("reflects W7-PR1 Start node Run Inputs and Task Variables", () => {
    const startText = entryText(OPERATOR_GUIDE.start);
    expect(startText).toContain("Run Inputs");
    expect(startText).toContain("Task Variables");
    expect(startText).not.toContain("Inputs drawer");
  });
});

describe("operator guide factual accuracy", () => {
  it("documents real XCom protocol and run limits in plain language", () => {
    const advanced = JSON.stringify(ADVANCED_SETTINGS_GUIDE);
    expect(advanced).toContain("XCOM ");
    expect(advanced).toContain("4,096");
    expect(advanced).toContain("32 keys");
    expect(advanced).toContain("NaN");
    expect(advanced).toContain("Infinity");
    expect(advanced).toContain("not colon");
    expect(advanced).toContain("0–5");
    expect(advanced).toContain("0–86,400");
    expect(advanced).toContain("24 hours");
    expect(advanced).toContain("3,600");
    expect(advanced).toContain("Exp. backoff");
    expect(advanced).toContain("Keep working directory");
    expect(advanced).toContain("Soft fail on timeout");
    expect(advanced).toContain("skipped");
  });

  it("keeps timeout, soft_fail, and preview semantics on all sensors and Wait", () => {
    for (const id of [
      "timedelta",
      "http_sensor",
      "sftp_sensor",
      "sql_sensor",
      "external_task_sensor",
      "python_sensor",
    ] as const) {
      const text = entryText(OPERATOR_GUIDE[id]);
      expect(text, id).toContain("Timeout");
      expect(text, id).toContain("Soft fail on timeout");
      expect(text, id).toContain("Test this node");
    }
  });

  it("documents TaskSkipException on Python, Python Branch, and Python Sensor", () => {
    for (const id of ["python", "python_branch", "python_sensor"] as const) {
      const text = entryText(OPERATOR_GUIDE[id]);
      expect(text, id).toContain("from taskops import TaskSkipException");
      expect(text, id).toContain("TaskSkipException");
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
      "xcom mode only",
      "template mode only",
      "all_done",
      "failure alert",
      "proceed",
      "Team Scope",
      "409",
      "SELECT INTO",
      "No arbitrary Python",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.short_circuit.xcom).toMatchObject({
      supported: true,
      keys: ["proceed"],
    });
  });

  it("documents http_sensor matching modes, security guards, RE2, and limits", () => {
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
      "5–3,600",
      "64 KiB",
      "4,096",
      "512",
      "RE2",
      "lookahead",
      "Redirects are never followed",
      "by default",
      "HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS",
      "HTTP_OPERATOR_ALLOWED_HOSTS",
      "status_code",
      "body",
      "matched",
    ]) {
      expect(text, expected).toContain(expected);
    }
    expect(OPERATOR_GUIDE.http_sensor.templateFields).toContain("headers[]");
    expect(OPERATOR_GUIDE.http_sensor.templateFields).not.toContain("headers");
  });

  it("documents trigger_task depth limit, guards, preview, and independent lifecycle", () => {
    const text = entryText(OPERATOR_GUIDE.trigger_task);
    for (const expected of [
      "target_dag_id",
      "inputs",
      "wait_for_completion",
      "poke_interval_seconds",
      "on_conflict",
      "propagate_failure",
      "active published version",
      "5 hops",
      "5–3,600",
      "15",
      "child_run_id",
      "child_status",
      "independent",
      "does not cancel",
      "Test this node",
    ]) {
      expect(text, expected).toContain(expected);
    }
  });

  it("documents external task sensor match modes and offset direction", () => {
    const text = entryText(OPERATOR_GUIDE.external_task_sensor);
    expect(text).toContain("aligned_schedule");
    expect(text).toContain("latest_within_window");
    expect(text).toContain("exact_run_id");
    expect(text).toContain("negative looks in the past");
    expect(text).toContain("positive looks in the future");
    expect(text).toContain("tolerance_seconds");
    expect(text).toContain("allowed_states");
    expect(text).toContain("failed_states");
    expect(text).toContain("two workers");
  });

  it("documents SQL options, file_import, and file_compress limits accurately", () => {
    const execute = entryText(OPERATOR_GUIDE.sql_execute);
    expect(execute).toContain("allow_multi_statement");
    expect(execute).toContain("autocommit");
    expect(execute).toContain("mutually exclusive");
    expect(execute).toContain("scalar");
    expect(execute).toContain("first_row");
    expect(execute).toContain("last result set");
    expect(entryText(OPERATOR_GUIDE.sql_export)).toContain("distinct filename");
    expect(entryText(OPERATOR_GUIDE.sql_export)).toContain("export.csv");

    const fileImport = entryText(OPERATOR_GUIDE.file_import);
    for (const expected of [
      "64 MiB",
      "100,000",
      "10,000",
      "truncate_insert",
      "rows_imported",
      "rolls back",
      "CREATE TABLE",
      "UPSERT",
      "409",
    ]) {
      expect(fileImport, expected).toContain(expected);
    }

    const fileCompress = entryText(OPERATOR_GUIDE.file_compress);
    for (const expected of ["Zip Slip", "Zip Bomb", "500 MiB", "1,000", "symlinks", "file_count", "size_bytes"]) {
      expect(fileCompress, expected).toContain(expected);
    }
  });

  it("documents TASKOPS_CONTEXT_JSON precedence on Python operators", () => {
    const text = entryText(OPERATOR_GUIDE.python);
    expect(text).toContain("TASKOPS_CONTEXT_JSON is always injected after node env and cannot be overridden");
    expect(text).toContain("Node env can override TASKOPS_XCOM_JSON and TASKOPS_DOWNSTREAM_IDS");
  });

  it("documents built-in date/run macros, Variables precedence, and trigger rules", () => {
    const syntax = PLACEHOLDERS_GUIDE.syntaxRows.map((row) => row.syntax);
    for (const macro of [
      "{{ input.<name> }}",
      "{{ var.<name> }}",
      "{{ xcom.<node_id>.<key> }}",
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
    expect(TRIGGER_RULES_GUIDE.rules.map((row) => row.rule)).toEqual([...TRIGGER_RULES]);
    expect(GLOBAL_GUIDE_SECTIONS.map((section) => section.id)).toEqual([
      "advanced",
      "placeholders",
      "trigger-rules",
    ]);
    expect(entryText(OPERATOR_GUIDE.timedelta)).toContain("defaults to UTC");
  });
});

describe("sql_export quick example", () => {
  it("stays short enough for the narrow guide drawer and remains valid JSON", () => {
    const example = OPERATOR_GUIDE.sql_export.examples[0];
    expect(example.language).toBe("json");
    const parsed = JSON.parse(example.code) as Record<string, string>;
    expect(parsed.data_source).toBe("warehouse");
    expect(parsed.format).toBe("csv");
    expect(parsed.sql).toContain("{{ ds }}");
    for (const line of example.code.split("\n")) {
      expect(line.length, line).toBeLessThanOrEqual(50);
    }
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
    }
    expect(xcomUsageHint("start")).toBeNull();
  });

  it("explains bash/ssh stdout, python helpers, SQL fetch modes, and auto-published keys", () => {
    expect(xcomUsageHint("bash")?.lines.join(" ")).toContain("echo or printf");
    expect(xcomUsageHint("ssh")?.example).toBe(xcomUsageHint("bash")?.example);
    expect(xcomUsageHint("python")?.lines.join(" ")).toContain("taskops.push_xcom");
    expect(xcomUsageHint("python_branch")?.lines.join(" ")).toContain("BRANCH");
    expect(xcomUsageHint("sql_execute")?.lines.join(" ")).toContain("fetch_mode");
    expect(xcomUsageHint("timedelta")?.lines.join(" ")).toContain("no XCom keys");
    expect(xcomUsageHint("example_echo")?.lines.join(" ")).toContain("taskops.push_xcom");
  });
});

describe("operator guide search", () => {
  it("returns nothing for an empty query", () => {
    expect(searchOperatorGuide("   ")).toEqual({ query: "", operators: [], sections: [] });
  });

  it("finds operators and sections by key ops keywords", () => {
    const xcom = searchOperatorGuide("XCOM");
    expect(xcom.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining(["bash", "python", "sql_execute", "sql_export", "http"]),
    );
    expect(xcom.sections.map((hit) => hit.section)).toContain("advanced");
    expect(xcom.sections.map((hit) => hit.section)).toContain("placeholders");

    const softFail = searchOperatorGuide("soft_fail");
    expect(softFail.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        "timedelta",
        "http_sensor",
        "sftp_sensor",
        "sql_sensor",
        "external_task_sensor",
        "python_sensor",
      ]),
    );
    expect(softFail.sections.map((hit) => hit.section)).toContain("trigger-rules");

    const autocommit = searchOperatorGuide("autocommit");
    expect(autocommit.operators.map((hit) => hit.id)).toEqual(["sql_execute"]);

    const keep = searchOperatorGuide("keep_working_directory");
    expect(keep.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining(["python", "python_branch"]),
    );

    const offset = searchOperatorGuide("offset_seconds");
    expect(offset.operators.map((hit) => hit.id)).toEqual(
      expect.arrayContaining(["timedelta", "external_task_sensor"]),
    );
  });

  it("searches operator labels, parameter names, and custom plugins case-insensitively", () => {
    expect(searchOperatorGuide("sftp sensor").operators.map((hit) => hit.id)).toContain(
      "sftp_sensor",
    );
    expect(searchOperatorGuide("FILENAME_PREFIX").operators.map((hit) => hit.id)).toEqual([
      "sql_export",
    ]);
    expect(searchOperatorGuide("zzzz-not-a-keyword")).toEqual({
      query: "zzzz-not-a-keyword",
      operators: [],
      sections: [],
    });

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
    expect(searchOperatorGuide("example_echo").operators).toEqual([]);
    expect(searchOperatorGuide("example_echo", [plugin]).operators.map((hit) => hit.id)).toEqual([
      "example_echo",
    ]);
    expect(
      searchOperatorGuide("example_echo", [plugin, { ...plugin, label: "Duplicate" }]).operators,
    ).toHaveLength(1);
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

  it("builds a guide from the plugin manifest and handles sensors and missing plugins", () => {
    const guide = buildPluginGuide(plugin);
    expect(guide.id).toBe("plugin_echo");
    expect(guide.builtin).toBe(false);
    expect(guide.params.map((param) => param.name)).toEqual(["message", "count", "mode"]);
    expect(guide.templateFields).toEqual(["message"]);
    expect(guide.xcom.supported).toBe(true);

    const sensor = buildPluginGuide({ ...plugin, id: "plugin_wait", kind: "sensor" });
    expect(sensor.summary).toContain("poke(context)");
    expect(sensor.advancedNotes.join(" ")).toContain("Soft fail on timeout");

    const missing = buildPluginGuide(null);
    expect(missing.summary).toContain("not loaded");
    expect(missing.params).toEqual([]);
    expect(guideForOperator("removed_plugin_x", null)?.summary).toContain("not loaded");
    expect(guideForOperator("sql_execute", null)?.builtin).toBe(true);
    expect(guideForOperator(null)).toBeNull();
    expect(operatorGuideHref("sql_execute")).toBe("/operator-guide?operator=sql_execute");
    expect(operatorGuideHref(null)).toBe("/operator-guide");
    expect(operatorGuideHref("a b")).toBe("/operator-guide?operator=a%20b");
  });
});
