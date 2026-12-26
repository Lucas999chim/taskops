import { describe, expect, it } from "vitest";

import {
  defaultConfig,
  definitionError,
  MAX_SENSOR_POKE_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MAX_WAIT_SECONDS,
  operatorLabel,
  parseDefinition,
  retryDefinitionError,
  serializeDefinition,
  shortCircuitModeConfig,
  timeoutDefinitionError,
  timeoutFieldText,
  timeoutInputValue,
  timeoutSecondsError,
  timeoutSecondsHint,
} from "@/lib/dagDefinition";

function definition(operator: string, config: Record<string, unknown>) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 0, y: 0 },
      },
      {
        id: "n2",
        display_name: "Custom",
        operator,
        config,
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 200, y: 0 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

describe("custom and removed operators", () => {
  it("keeps a custom plugin node and its config when parsing", () => {
    const parsed = parseDefinition(
      definition("example_echo", { message: "hi", count: 0, verbose: false, source: "7" }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.operator).toBe("example_echo");
    expect(node?.config).toEqual({ message: "hi", count: 0, verbose: false, source: "7" });
  });

  it("keeps a removed plugin node so the canvas can show it as unavailable", () => {
    const parsed = parseDefinition(definition("removed_plugin", { legacy: { a: 1 } }));
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.operator).toBe("removed_plugin");
    expect(node?.config).toEqual({ legacy: { a: 1 } });
  });

  it("round-trips an unknown operator without applying built-in defaults", () => {
    const parsed = parseDefinition(definition("removed_plugin", { old_value: "keep me" }));
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.operator).toBe("removed_plugin");
    expect(node?.config).toEqual({ old_value: "keep me" });
  });

  it("does not block publishing a graph whose plugin is missing", () => {
    const parsed = parseDefinition(definition("removed_plugin", { old_value: "keep me" }));
    expect(definitionError(parsed)).toBeNull();
  });

  it("rejects overflowing Wait seconds and offsets", () => {
    for (const config of [
      { seconds: 1e308 },
      { seconds: 86_400_000_000_000 },
      { seconds: MAX_WAIT_SECONDS + 1 },
      { seconds: -1 },
      { mode: "relative_schedule", offset_seconds: 1e308 },
      { mode: "relative_schedule", offset_seconds: MAX_WAIT_SECONDS + 1 },
    ]) {
      const parsed = parseDefinition(definition("timedelta", config));
      expect(definitionError(parsed)).not.toBeNull();
    }
    const ok = parseDefinition(
      definition("timedelta", { seconds: MAX_WAIT_SECONDS }),
    );
    expect(definitionError(ok)).toBeNull();
  });

  it("keeps Wait soft_fail when the definition is saved", () => {
    const parsed = parseDefinition(
      definition("timedelta", { seconds: 5, soft_fail: true }),
    );
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.config).toEqual({ seconds: 5, soft_fail: true });
  });

  it("rejects an sftp_sensor poke interval above one day", () => {
    for (const value of [86_401, 1e308, MAX_SENSOR_POKE_SECONDS + 1]) {
      const parsed = parseDefinition(
        definition("sftp_sensor", {
          host: "box",
          remote_path: "/incoming",
          match_pattern: "*.csv",
          poke_interval_seconds: value,
        }),
      );
      expect(definitionError(parsed)).not.toBeNull();
    }
    const ok = parseDefinition(
      definition("sftp_sensor", {
        host: "box",
        remote_path: "/incoming",
        match_pattern: "*.csv",
        poke_interval_seconds: MAX_SENSOR_POKE_SECONDS,
      }),
    );
    expect(definitionError(ok)).toBeNull();
  });

  it("validates the Python sensor controls and keeps the code", () => {
    for (const config of [
      { code: "", poke_interval_seconds: 5 },
      { code: "True", poke_interval_seconds: 4 },
      { code: "True", poke_interval_seconds: 86_401 },
    ]) {
      const parsed = parseDefinition(definition("python_sensor", config));
      expect(definitionError(parsed)).not.toBeNull();
    }
    const parsed = parseDefinition(
      definition("python_sensor", {
        code: "def poke(context):\n    return True",
        poke_interval_seconds: 5,
        soft_fail: true,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.config).toEqual({
      code: "def poke(context):\n    return True",
      poke_interval_seconds: 5,
      soft_fail: true,
    });
  });

  it("validates and round-trips the HTTP sensor", () => {
    for (const config of [
      { http_connection: "api", path: "" },
      { http_connection: "api", path: "/status", poke_interval_seconds: 4 },
      { http_connection: "api", path: "/status", poke_interval_seconds: 3601 },
      { http_connection: "api", path: "/status", request_timeout_seconds: 0 },
      { http_connection: "api", path: "/status", request_timeout_seconds: 61 },
      {
        http_connection: "api",
        path: "/status",
        response_check_mode: "json_path_equals",
        json_path: "",
        expected_value: "ok",
      },
      {
        http_connection: "api",
        path: "/status",
        response_check_mode: "regex",
        pattern: "",
      },
      {
        http_connection: "api",
        path: "/status",
        response_check_mode: "regex",
        pattern: "a".repeat(513),
      },
    ]) {
      const parsed = parseDefinition(definition("http_sensor", config));
      expect(definitionError(parsed)).not.toBeNull();
    }

    const parsed = parseDefinition(
      definition("http_sensor", {
        http_connection: "api",
        method: "POST",
        path: "/jobs",
        headers: '{"X-Trace": "{{ input.trace }}"}',
        body: '{"a": 1}',
        expected_status: "200,202",
        response_check_mode: "json_path_equals",
        json_path: "data.status",
        expected_value: "completed",
        poke_interval_seconds: 15,
        request_timeout_seconds: 20,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    expect(saved.nodes.find((item) => item.id === "n2")?.config).toEqual({
      http_connection: "api",
      method: "POST",
      path: "/jobs",
      headers: '{"X-Trace": "{{ input.trace }}"}',
      body: '{"a": 1}',
      expected_status: "200,202",
      response_check_mode: "json_path_equals",
      json_path: "data.status",
      expected_value: "completed",
      poke_interval_seconds: 15,
      request_timeout_seconds: 20,
    });

    const regex = parseDefinition(
      definition("http_sensor", {
        http_connection: "api",
        path: "/status",
        response_check_mode: "regex",
        pattern: "READY-\\d+",
      }),
    );
    expect(definitionError(regex)).toBeNull();
    expect(serializeDefinition(regex).nodes.find((item) => item.id === "n2")?.config).toEqual({
      http_connection: "api",
      method: "GET",
      path: "/status",
      expected_status: "200",
      response_check_mode: "regex",
      pattern: "READY-\\d+",
      poke_interval_seconds: 30,
      request_timeout_seconds: 15,
    });
  });

  it("validates and round-trips the SQL sensor", () => {
    for (const config of [
      { data_source: "db", sql: "SELECT 1", poke_interval_seconds: 4 },
      { data_source: "db", sql: "SELECT 1", poke_interval_seconds: 1e308 },
    ]) {
      const parsed = parseDefinition(definition("sql_sensor", config));
      expect(definitionError(parsed)).not.toBeNull();
    }
    const parsed = parseDefinition(
      definition("sql_sensor", {
        data_source: "db",
        sql: "SELECT 1",
        success_condition: "row_exists",
        poke_interval_seconds: 5,
        fail_on_empty: true,
        soft_fail: true,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.config).toEqual({
      data_source: "db",
      sql: "SELECT 1",
      success_condition: "row_exists",
      poke_interval_seconds: 5,
      fail_on_empty: true,
      soft_fail: true,
    });
  });

  it("validates and round-trips the external task sensor", () => {
    for (const config of [
      { external_dag_id: "" },
      { external_dag_id: "abc" },
      { external_dag_id: "1", match_mode: "latest_within_window", window_seconds: 10 },
      { external_dag_id: "1", match_mode: "exact_run_id", external_run_id: "abc" },
      { external_dag_id: "1", allowed_states: [] },
      { external_dag_id: "1", failed_states: ["bogus"] },
      { external_dag_id: "1", poke_interval_seconds: 4 },
    ]) {
      const parsed = parseDefinition(definition("external_task_sensor", config));
      expect(definitionError(parsed)).not.toBeNull();
    }
    const parsed = parseDefinition(
      definition("external_task_sensor", {
        external_dag_id: "7",
        external_node_id: "extract",
        match_mode: "exact_run_id",
        external_run_id: "{{ xcom.upstream.run_id }}",
        allowed_states: ["success", "failed"],
        failed_states: ["cancelled"],
        poke_interval_seconds: 60,
        soft_fail: true,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.config).toMatchObject({
      external_dag_id: "7",
      external_node_id: "extract",
      match_mode: "exact_run_id",
      external_run_id: "{{ xcom.upstream.run_id }}",
      allowed_states: ["success", "failed"],
      failed_states: ["cancelled"],
      poke_interval_seconds: 60,
      soft_fail: true,
    });
  });

  it("validates and round-trips trigger_task", () => {
    expect(defaultConfig("trigger_task")).toEqual({
      target_dag_id: "",
      wait_for_completion: true,
      poke_interval_seconds: 15,
      on_conflict: "fail",
      propagate_failure: true,
    });
    for (const config of [
      { target_dag_id: "" },
      { target_dag_id: "abc" },
      { target_dag_id: "1", inputs: "[1, 2]" },
      { target_dag_id: "1", inputs: "not json" },
      { target_dag_id: "1", inputs: 3 },
      { target_dag_id: "1", wait_for_completion: "yes" },
      { target_dag_id: "1", propagate_failure: 1 },
      { target_dag_id: "1", on_conflict: "retry" },
      { target_dag_id: "1", poke_interval_seconds: 4 },
      { target_dag_id: "1", poke_interval_seconds: 3601 },
    ]) {
      const parsed = parseDefinition(definition("trigger_task", config));
      expect(definitionError(parsed), JSON.stringify(config)).not.toBeNull();
    }
    const parsed = parseDefinition(
      definition("trigger_task", {
        target_dag_id: 42,
        inputs: '{"region": "{{ input.region }}"}',
        wait_for_completion: false,
        poke_interval_seconds: 30,
        on_conflict: "wait",
        propagate_failure: false,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    const node = serializeDefinition(parsed).nodes.find((item) => item.id === "n2");
    expect(node?.config).toMatchObject({
      target_dag_id: "42",
      inputs: '{"region": "{{ input.region }}"}',
      wait_for_completion: false,
      poke_interval_seconds: 30,
      on_conflict: "wait",
      propagate_failure: false,
    });
    // A template-produced whole JSON document is allowed by the static check.
    const templated = parseDefinition(
      definition("trigger_task", { target_dag_id: "7", inputs: "{{ var.payload }}" }),
    );
    expect(definitionError(templated)).toBeNull();
    // Object inputs survive parsing and saving.
    const objectInputs = parseDefinition(
      definition("trigger_task", { target_dag_id: "7", inputs: { label: "{{ var.env }}", n: 2 } }),
    );
    expect(definitionError(objectInputs)).toBeNull();
    expect(
      serializeDefinition(objectInputs).nodes.find((item) => item.id === "n2")?.config,
    ).toMatchObject({ inputs: { label: "{{ var.env }}", n: 2 } });
    // Omitted optional fields normalize back to their defaults.
    const defaults = parseDefinition(definition("trigger_task", { target_dag_id: "7" }));
    expect(serializeDefinition(defaults).nodes.find((item) => item.id === "n2")?.config).toMatchObject({
      target_dag_id: "7",
      wait_for_completion: true,
      poke_interval_seconds: 15,
      on_conflict: "fail",
      propagate_failure: true,
    });
    expect(operatorLabel("trigger_task")).toBe("Trigger Task");
  });

  it("labels an unknown operator with its raw id and has no built-in defaults", () => {
    expect(operatorLabel("removed_plugin")).toBe("removed_plugin");
    expect(defaultConfig("removed_plugin")).toEqual({});
  });

  it("drops an operator id that cannot be a plugin id", () => {
    const parsed = parseDefinition(definition("not a valid id!", {}));
    expect(parsed.nodes.some((item) => item.id === "n2")).toBe(false);
  });
});

describe("node retry settings", () => {
  it("round-trips max_retries, retry_delay_seconds and retry_exponential_backoff", () => {
    const parsed = parseDefinition(
      definition("bash", {
        command: "true",
        max_retries: 2,
        retry_delay_seconds: 5,
        retry_exponential_backoff: true,
      }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.config).toMatchObject({
      max_retries: 2,
      retry_delay_seconds: 5,
      retry_exponential_backoff: true,
    });
    const saved = serializeDefinition(parsed);
    const savedNode = saved.nodes.find((item) => item.id === "n2");
    expect(savedNode?.config).toMatchObject({
      max_retries: 2,
      retry_delay_seconds: 5,
      retry_exponential_backoff: true,
    });
  });

  it("clamps retry values on serialize and leaves absent keys absent", () => {
    const parsed = parseDefinition(
      definition("bash", {
        command: "true",
        max_retries: 9,
        retry_delay_seconds: -3,
        retry_exponential_backoff: false,
      }),
    );
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.config.max_retries).toBe(5);
    expect(node?.config.retry_delay_seconds).toBe(0);
    expect(node?.config.retry_exponential_backoff).toBe(false);

    const plain = serializeDefinition(
      parseDefinition(definition("bash", { command: "true" })),
    );
    const plainNode = plain.nodes.find((item) => item.id === "n2");
    expect(plainNode?.config.max_retries).toBeUndefined();
    expect(plainNode?.config.retry_delay_seconds).toBeUndefined();
    expect(plainNode?.config.retry_exponential_backoff).toBeUndefined();
  });
});

describe("shared node timeout", () => {
  it("keeps timeout_seconds when parsing and saving", () => {
    const parsed = parseDefinition(
      definition("bash", { command: "true", timeout_seconds: 30 }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.config).toMatchObject({ timeout_seconds: 30 });
    const saved = serializeDefinition(parsed);
    expect(saved.nodes.find((item) => item.id === "n2")?.config).toMatchObject({
      timeout_seconds: 30,
    });
  });

  it("rejects a timeout that is a bool, an invalid string, non-finite, negative, or too large", () => {
    for (const value of [
      true,
      false,
      "abc",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      MAX_TIMEOUT_SECONDS + 0.1,
      MAX_TIMEOUT_SECONDS + 1,
      1e308,
    ]) {
      const parsed = parseDefinition(
        definition("bash", { command: "true", timeout_seconds: value }),
      );
      expect(definitionError(parsed)).toBe(
        "n2: timeout_seconds must be a finite number between 0 and 86400",
      );
      expect(timeoutDefinitionError(parsed)).toBe(
        "n2: timeout_seconds must be a finite number between 0 and 86400",
      );
    }
  });

  it("accepts 0, absent, explicit null, blank strings, and the maximum", () => {
    for (const config of [
      { command: "true", timeout_seconds: 0 },
      { command: "true" },
      { command: "true", timeout_seconds: null },
      { command: "true", timeout_seconds: "" },
      { command: "true", timeout_seconds: "   " },
      { command: "true", timeout_seconds: MAX_TIMEOUT_SECONDS },
    ]) {
      const parsed = parseDefinition(definition("bash", config));
      expect(definitionError(parsed)).toBeNull();
      expect(timeoutDefinitionError(parsed)).toBeNull();
    }
  });

  it("loads an old snapshot without a timeout and keeps the key omitted", () => {
    const parsed = parseDefinition(definition("bash", { command: "echo old" }));
    expect(definitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    const config = saved.nodes.find((item) => item.id === "n2")?.config;
    expect(config?.timeout_seconds).toBeUndefined();
    expect(config !== undefined && "timeout_seconds" in config).toBe(false);
  });

  it("keeps an explicit null timeout as no deadline instead of falling back to the default", () => {
    const parsed = parseDefinition(
      definition("bash", { command: "true", timeout_seconds: null }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.config.timeout_seconds).toBeNull();
    expect(definitionError(parsed)).toBeNull();
    expect(timeoutDefinitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    const config = saved.nodes.find((item) => item.id === "n2")?.config;
    expect(config?.timeout_seconds).toBeNull();
    expect(config !== undefined && "timeout_seconds" in config).toBe(true);
  });

  it("normalizes a finite legacy timeout string to a number when saving", () => {
    const parsed = parseDefinition(
      definition("bash", { command: "true", timeout_seconds: "30" }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.config.timeout_seconds).toBe(30);
    expect(definitionError(parsed)).toBeNull();
    const saved = serializeDefinition(parsed);
    expect(saved.nodes.find((item) => item.id === "n2")?.config.timeout_seconds).toBe(30);
  });

  it("keeps an invalid legacy timeout so saving refuses it instead of dropping it", () => {
    const parsed = parseDefinition(
      definition("bash", { command: "true", timeout_seconds: "abc" }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.config.timeout_seconds).toBe("abc");
    expect(definitionError(parsed)).toBe(
      "n2: timeout_seconds must be a finite number between 0 and 86400",
    );
    expect(timeoutDefinitionError(parsed)).toBe(
      "n2: timeout_seconds must be a finite number between 0 and 86400",
    );
    const saved = serializeDefinition(parsed);
    expect(saved.nodes.find((item) => item.id === "n2")?.config.timeout_seconds).toBe("abc");
  });

  it("keeps an object or array legacy timeout so saving refuses it", () => {
    for (const raw of [{ legacy: true }, ["30"], { nested: { value: 1 } }]) {
      const parsed = parseDefinition(
        definition("bash", { command: "true", timeout_seconds: raw }),
      );
      const node = parsed.nodes.find((item) => item.id === "n2");
      expect(node?.config.timeout_seconds).toEqual(raw);
      expect(definitionError(parsed)).toBe(
        "n2: timeout_seconds must be a finite number between 0 and 86400",
      );
      expect(timeoutDefinitionError(parsed)).toBe(
        "n2: timeout_seconds must be a finite number between 0 and 86400",
      );
      const saved = serializeDefinition(parsed);
      expect(saved.nodes.find((item) => item.id === "n2")?.config.timeout_seconds).toEqual(raw);
    }
  });

  it("shows an object or array legacy timeout in the inspector field", () => {
    expect(timeoutFieldText({ legacy: true })).toBe('{"legacy":true}');
    expect(timeoutFieldText(["30"])).toBe('["30"]');
  });

  it("normalizes legacy empty and whitespace timeout strings to explicit null", () => {
    for (const raw of ["", "   ", "\t\n"]) {
      const parsed = parseDefinition(
        definition("bash", { command: "true", timeout_seconds: raw }),
      );
      const node = parsed.nodes.find((item) => item.id === "n2");
      expect(node?.config.timeout_seconds).toBeNull();
      expect(definitionError(parsed)).toBeNull();
      expect(timeoutDefinitionError(parsed)).toBeNull();
      const saved = serializeDefinition(parsed);
      const config = saved.nodes.find((item) => item.id === "n2")?.config;
      expect(config?.timeout_seconds).toBeNull();
      expect(config !== undefined && "timeout_seconds" in config).toBe(true);
    }
  });

  it("normalizes decimal legacy timeout strings with surrounding space", () => {
    for (const [raw, expected] of [
      [" 30 ", 30],
      ["30.5", 30.5],
      ["1e3", 1000],
    ] as const) {
      const parsed = parseDefinition(
        definition("bash", { command: "true", timeout_seconds: raw }),
      );
      const node = parsed.nodes.find((item) => item.id === "n2");
      expect(node?.config.timeout_seconds).toBe(expected);
      expect(definitionError(parsed)).toBeNull();
      const saved = serializeDefinition(parsed);
      expect(saved.nodes.find((item) => item.id === "n2")?.config.timeout_seconds).toBe(expected);
    }
  });

  it("never reads a non-decimal legacy timeout string as a number", () => {
    for (const raw of ["0x10", "0b10", "0o10", "Infinity", "NaN"]) {
      const parsed = parseDefinition(
        definition("bash", { command: "true", timeout_seconds: raw }),
      );
      const node = parsed.nodes.find((item) => item.id === "n2");
      expect(node?.config.timeout_seconds).toBe(raw);
      expect(definitionError(parsed)).toBe(
        "n2: timeout_seconds must be a finite number between 0 and 86400",
      );
      expect(timeoutDefinitionError(parsed)).toBe(
        "n2: timeout_seconds must be a finite number between 0 and 86400",
      );
      const saved = serializeDefinition(parsed);
      expect(saved.nodes.find((item) => item.id === "n2")?.config.timeout_seconds).toBe(raw);
    }
  });

  it("rejects a numeric legacy string above the maximum after normalization", () => {
    const parsed = parseDefinition(
      definition("bash", { command: "true", timeout_seconds: "1e308" }),
    );
    expect(definitionError(parsed)).toBe(
      "n2: timeout_seconds must be a finite number between 0 and 86400",
    );
    expect(timeoutDefinitionError(parsed)).toBe(
      "n2: timeout_seconds must be a finite number between 0 and 86400",
    );
  });

  it("lets an incomplete draft keep a valid timeout when saving", () => {
    const parsed = parseDefinition(
      definition("bash", { command: "", timeout_seconds: 30 }),
    );
    expect(timeoutDefinitionError(parsed)).toBeNull();
  });
});

describe("timeout field input", () => {
  const MESSAGE = "timeout_seconds must be a finite number between 0 and 86400";

  it("shows a legacy invalid value instead of rendering it blank", () => {
    for (const raw of ["0x10", "0b10", "0o10", "abc", "-1", "86401", "Infinity"]) {
      expect(timeoutFieldText(raw)).toBe(raw);
      expect(timeoutSecondsError(raw)).toBe(MESSAGE);
    }
    expect(timeoutFieldText(30)).toBe("30");
    expect(timeoutFieldText(30.5)).toBe("30.5");
    expect(timeoutFieldText(undefined)).toBe("");
    expect(timeoutFieldText(null)).toBe("");
    expect(timeoutFieldText("   ")).toBe("");
    expect(timeoutSecondsError(undefined)).toBeNull();
    expect(timeoutSecondsError(null)).toBeNull();
    expect(timeoutSecondsError("")).toBeNull();
    expect(timeoutSecondsError("   ")).toBeNull();
  });

  it("accepts blank and plain decimal text only", () => {
    for (const blank of ["", "   "]) {
      expect(timeoutInputValue(blank)).toEqual({ value: null, error: null });
    }
    for (const [text, expected] of [
      ["30", 30],
      ["30.5", 30.5],
      ["1e3", 1000],
      [" 30 ", 30],
      ["010", 10],
      ["86400", 86400],
      ["0", 0],
    ] as const) {
      expect(timeoutInputValue(text)).toEqual({ value: expected, error: null });
    }
  });

  it("keeps non-decimal and out-of-range text raw so Publish still refuses it", () => {
    for (const text of ["0x10", "0b10", "0o10", "abc", "NaN", "Infinity", "-1", "86401", "1e3.5"]) {
      const result = timeoutInputValue(text);
      expect(result.value).toBe(text);
      expect(result.error).toBe(MESSAGE);
    }
  });

  it("does not silently read 0x10 as 10 or 16", () => {
    expect(timeoutInputValue("0x10").value).toBe("0x10");
    expect(timeoutInputValue("0x10").error).toBe(MESSAGE);
  });

  it("explains omitted, explicit null, and numeric timeout hints differently", () => {
    expect(timeoutSecondsHint(undefined)).toContain("workspace default timeout");
    expect(timeoutSecondsHint(undefined)).toContain("Clear");
    expect(timeoutSecondsHint(null)).toContain("No deadline");
    expect(timeoutSecondsHint(null)).toContain("overrides the workspace default timeout");
    expect(timeoutSecondsHint(30)).toContain("Maximum 86400 seconds");
    expect(timeoutSecondsHint(30)).not.toContain("workspace default timeout");
    expect(timeoutSecondsHint(undefined)).not.toContain("Leave empty for no limit");
  });
});

describe("retryDefinitionError", () => {
  it("refuses invalid retry settings and control-node retry keys", () => {
    for (const bad of [
      { retry_delay_seconds: -1 },
      { retry_delay_seconds: 86_401 },
      { retry_delay_seconds: 1.5 },
      { retry_exponential_backoff: "yes" },
    ]) {
      const parsed = parseDefinition(
        definition("bash", { command: "true", ...bad } as Record<string, unknown>),
      );
      expect(retryDefinitionError(parsed), JSON.stringify(bad)).not.toBeNull();
    }
    const valid = parseDefinition(
      definition("bash", {
        command: "true",
        max_retries: 2,
        retry_delay_seconds: 5,
        retry_exponential_backoff: true,
      }),
    );
    expect(retryDefinitionError(valid)).toBeNull();
    const control = {
      nodes: [
        {
          id: "start",
          display_name: "Start",
          operator: "start",
          config: { retry_delay_seconds: 5 },
          pass_output_to_downstream: false,
          inputs: [],
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      variables: [],
    };
    expect(retryDefinitionError(control)).toContain("control nodes do not support");
  });
});


describe("short_circuit config", () => {
  it("uses the contract defaults and parses each condition mode", () => {
    expect(defaultConfig("short_circuit")).toEqual({
      mode: "xcom",
      upstream_node_id: "",
      key: "",
      comparator: "truthy",
      template: "",
      value: "",
      data_source: "",
      sql: "",
      check_mode: "truthy",
    });
    const xcom = parseDefinition(
      definition("short_circuit", {
        mode: "xcom",
        upstream_node_id: "n1",
        key: "rows",
        comparator: "gt",
        value: "0",
      }),
    );
    expect(xcom.nodes[1].config).toMatchObject({
      mode: "xcom",
      upstream_node_id: "n1",
      key: "rows",
      comparator: "gt",
      value: "0",
    });
    expect(serializeDefinition(xcom).nodes[1]).toMatchObject({
      operator: "short_circuit",
      config: {
        mode: "xcom",
        upstream_node_id: "n1",
        key: "rows",
        comparator: "gt",
        value: "0",
      },
    });
    const template = parseDefinition(
      definition("short_circuit", {
        mode: "template",
        template: "{{ var.enabled }}",
        comparator: "equals",
        value: "true",
      }),
    );
    expect(serializeDefinition(template).nodes[1].config).toEqual({
      mode: "template",
      template: "{{ var.enabled }}",
      comparator: "equals",
      value: "true",
    });
    const sql = parseDefinition(
      definition("short_circuit", {
        mode: "sql",
        data_source: "warehouse",
        sql: "SELECT 1",
        check_mode: "row_exists",
        timeout_seconds: 30,
        max_retries: 2,
        retry_delay_seconds: 5,
        retry_exponential_backoff: true,
      }),
    );
    expect(serializeDefinition(sql).nodes[1].config).toMatchObject({
      mode: "sql",
      data_source: "warehouse",
      sql: "SELECT 1",
      check_mode: "row_exists",
      timeout_seconds: 30,
      max_retries: 2,
      retry_delay_seconds: 5,
      retry_exponential_backoff: true,
    });
  });

  it("refuses retry delay keys on inline modes and allows them on sql mode", () => {
    const inline = parseDefinition(
      definition("short_circuit", {
        mode: "template",
        template: "true",
        comparator: "truthy",
        retry_delay_seconds: 5,
      }),
    );
    expect(retryDefinitionError(inline)).toContain("control nodes do not support");
    const sql = parseDefinition(
      definition("short_circuit", {
        mode: "sql",
        data_source: "warehouse",
        sql: "SELECT 1",
        retry_delay_seconds: 5,
        retry_exponential_backoff: true,
      }),
    );
    expect(retryDefinitionError(sql)).toBeNull();
  });
});

describe("file_import config", () => {
  it("uses the contract defaults and round-trips every field", () => {
    expect(defaultConfig("file_import")).toEqual({
      data_source: "",
      source_path: "",
      file_format: "auto",
      delimiter: ",",
      encoding: "utf-8",
      target_table: "",
      write_mode: "append",
      batch_size: 1000,
      max_rows: 100000,
    });
    expect(operatorLabel("file_import")).toBe("File Import");
    const parsed = parseDefinition(
      definition("file_import", {
        data_source: "7",
        source_path: "{{ xcom.export.output_path }}",
        file_format: "xlsx",
        sheet_name: "Orders",
        delimiter: ";",
        encoding: "latin-1",
        target_table: "public.orders",
        write_mode: "truncate_insert",
        column_mapping: '{"Order ID": "order_id"}',
        batch_size: 250,
        max_rows: 2000,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    expect(serializeDefinition(parsed).nodes[1].config).toEqual({
      data_source: "7",
      source_path: "{{ xcom.export.output_path }}",
      file_format: "xlsx",
      sheet_name: "Orders",
      delimiter: ";",
      encoding: "latin-1",
      target_table: "public.orders",
      write_mode: "truncate_insert",
      column_mapping: '{"Order ID": "order_id"}',
      batch_size: 250,
      max_rows: 2000,
    });
    const mappedObject = parseDefinition(
      definition("file_import", {
        data_source: "7",
        source_path: "{{ input.feed }}",
        target_table: "orders",
        column_mapping: { "Order ID": "order_id" },
      }),
    );
    expect(serializeDefinition(mappedObject).nodes[1].config.column_mapping).toEqual({
      "Order ID": "order_id",
    });
  });
});

describe("file_compress config", () => {
  it("uses the contract defaults and round-trips every field", () => {
    expect(defaultConfig("file_compress")).toEqual({
      action: "compress",
      format: "zip",
      source_paths: "",
      output_path: "",
      overwrite: true,
      allow_download: true,
    });
    expect(operatorLabel("file_compress")).toBe("File Compress");
    const parsed = parseDefinition(
      definition("file_compress", {
        action: "extract",
        format: "gzip",
        source_paths: "archives/{{ xcom.pack.output_path }}",
        output_path: "restored",
        overwrite: false,
        allow_download: false,
      }),
    );
    expect(definitionError(parsed)).toBeNull();
    expect(serializeDefinition(parsed).nodes[1].config).toEqual({
      action: "extract",
      format: "gzip",
      source_paths: "archives/{{ xcom.pack.output_path }}",
      output_path: "restored",
      overwrite: false,
      allow_download: false,
    });
  });

  it("normalizes list source_paths and keeps invalid raw enum values visible for validation", () => {
    const fromList = parseDefinition(
      definition("file_compress", {
        source_paths: ["exports/*.xlsx", "reports/a.csv"],
        output_path: "bundle.zip",
      }),
    );
    expect(fromList.nodes[1].config.source_paths).toBe("exports/*.xlsx\nreports/a.csv");
    expect(fromList.nodes[1].config.format).toBe("zip");
    expect(fromList.nodes[1].config.action).toBe("compress");
    expect(definitionError(fromList)).toBeNull();

    const invalid = parseDefinition(
      definition("file_compress", {
        action: "unzip",
        format: "tar",
        source_paths: "a.txt",
        output_path: "out.zip",
        overwrite: "yes",
      }),
    );
    expect(invalid.nodes[1].config.action).toBe("unzip");
    expect(invalid.nodes[1].config.format).toBe("tar");
    expect(invalid.nodes[1].config.overwrite).toBe("yes");
    expect(definitionError(invalid)).not.toBeNull();
  });

  it("clears executable run limits when a short_circuit leaves SQL mode", () => {
    const sqlConfig = {
      mode: "sql" as const,
      data_source: "warehouse",
      sql: "SELECT 1",
      check_mode: "row_exists" as const,
      timeout_seconds: 30,
      max_retries: 2,
      retry_delay_seconds: 5,
      retry_exponential_backoff: true,
    };
    const template = shortCircuitModeConfig(sqlConfig, "template");
    expect(template).toEqual({
      mode: "template",
      data_source: "warehouse",
      sql: "SELECT 1",
      check_mode: "row_exists",
    });
    for (const key of [
      "timeout_seconds",
      "max_retries",
      "retry_delay_seconds",
      "retry_exponential_backoff",
    ]) {
      expect(Object.prototype.hasOwnProperty.call(template, key)).toBe(false);
    }
    // The previous config object passed to React state stays untouched.
    expect(sqlConfig.timeout_seconds).toBe(30);
    expect(sqlConfig.max_retries).toBe(2);

    const xcom = shortCircuitModeConfig(sqlConfig, "xcom");
    expect(xcom.mode).toBe("xcom");
    expect("timeout_seconds" in xcom).toBe(false);

    const backToSql = shortCircuitModeConfig(
      { mode: "template", template: "{{ var.enabled }}", timeout_seconds: 12 },
      "sql",
    );
    expect(backToSql.timeout_seconds).toBe(12);
  });
});
