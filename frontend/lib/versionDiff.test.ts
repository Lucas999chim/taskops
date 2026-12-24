import { describe, expect, it } from "vitest";

import {
  buildFieldDiff,
  canonicalJson,
  definitionsIdentical,
  diffDefinitions,
  diffLines,
  isSensitiveKey,
  normalizeSensitiveKey,
  prettyJson,
} from "@/lib/versionDiff";

const START_V1 = {
  id: "start",
  display_name: "Start",
  operator: "start",
  config: {},
  inputs: [{ name: "greeting", type: "string", required: true, sensitive: false }],
  position: { x: 40, y: 120 },
};

const WRITE_V1 = {
  id: "write",
  display_name: "Write",
  operator: "bash",
  pass_output_to_downstream: false,
  config: { command: "echo v1\nkeep me\nold line" },
  position: { x: 340, y: 120 },
};

const LEGACY_V1 = {
  id: "legacy",
  display_name: "Legacy wait",
  operator: "timedelta",
  pass_output_to_downstream: false,
  config: { seconds: 5 },
  position: { x: 340, y: 280 },
};

const START_V2 = {
  ...START_V1,
  inputs: [
    { name: "greeting", type: "string", required: false, sensitive: false },
    { name: "count", type: "number", required: false, sensitive: false },
  ],
};

const WRITE_V2 = {
  ...WRITE_V1,
  config: { command: "echo v1\nkeep me\nnew line\nextra" },
  position: { x: 420, y: 140 },
};

const NOTIFY_V2 = {
  id: "notify",
  display_name: "Notify",
  operator: "bash",
  pass_output_to_downstream: false,
  config: { command: "echo notify" },
  position: { x: 640, y: 120 },
};

const V1 = {
  nodes: [START_V1, WRITE_V1, LEGACY_V1],
  edges: [
    { source: "start", target: "write" },
    { source: "start", target: "legacy" },
  ],
  variables: [
    { name: "env", value: "dev" },
    { name: "region", value: "eu" },
  ],
};

const V2 = {
  nodes: [START_V2, WRITE_V2, NOTIFY_V2],
  edges: [
    { source: "start", target: "write" },
    { source: "write", target: "notify" },
  ],
  variables: [
    { name: "env", value: "prod" },
    { name: "debug", value: "true" },
  ],
};

describe("diffLines", () => {
  it("keeps common context and reports removals before additions with line numbers", () => {
    const lines = diffLines("echo v1\nkeep me\nold line", "echo v1\nkeep me\nnew line\nextra");
    expect(lines).toEqual([
      { type: "same", leftLine: 1, rightLine: 1, text: "echo v1" },
      { type: "same", leftLine: 2, rightLine: 2, text: "keep me" },
      { type: "remove", leftLine: 3, rightLine: null, text: "old line" },
      { type: "add", leftLine: null, rightLine: 3, text: "new line" },
      { type: "add", leftLine: null, rightLine: 4, text: "extra" },
    ]);
  });

  it("tracks insertions in the middle of a script without marking unchanged lines", () => {
    const before = "import os\n\ndef run():\n    return 1\n\nrun()";
    const after = "import os\nimport sys\n\ndef run():\n    print(sys.version)\n    return 1\n\nrun()";
    const lines = diffLines(before, after);
    expect(lines.filter((line) => line.type === "same").map((line) => line.text)).toEqual([
      "import os",
      "",
      "def run():",
      "    return 1",
      "",
      "run()",
    ]);
    expect(lines.filter((line) => line.type === "add").map((line) => [line.rightLine, line.text])).toEqual([
      [2, "import sys"],
      [5, "    print(sys.version)"],
    ]);
    expect(lines.some((line) => line.type === "remove")).toBe(false);
  });

  it("handles pure additions, pure removals, empty lines, and CRLF input", () => {
    expect(diffLines(null, "a\nb")).toEqual([
      { type: "add", leftLine: null, rightLine: 1, text: "a" },
      { type: "add", leftLine: null, rightLine: 2, text: "b" },
    ]);
    expect(diffLines("a\nb", null)).toEqual([
      { type: "remove", leftLine: 1, rightLine: null, text: "a" },
      { type: "remove", leftLine: 2, rightLine: null, text: "b" },
    ]);
    expect(diffLines("a\r\n\r\nb", "a\n\nb")).toEqual([
      { type: "same", leftLine: 1, rightLine: 1, text: "a" },
      { type: "same", leftLine: 2, rightLine: 2, text: "" },
      { type: "same", leftLine: 3, rightLine: 3, text: "b" },
    ]);
  });
});

describe("diffDefinitions", () => {
  it("reports identical definitions, ignoring key and node order", () => {
    const left = {
      nodes: [START_V1, WRITE_V1],
      edges: [{ source: "start", target: "write" }],
      variables: [{ name: "env", value: "dev" }],
    };
    const right = {
      variables: [{ value: "dev", name: "env" }],
      edges: [{ target: "write", source: "start" }],
      nodes: [
        {
          position: { y: 120, x: 340 },
          config: { command: "echo v1\nkeep me\nold line" },
          pass_output_to_downstream: false,
          operator: "bash",
          display_name: "Write",
          id: "write",
        },
        {
          inputs: [{ sensitive: false, required: true, type: "string", name: "greeting" }],
          config: {},
          operator: "start",
          display_name: "Start",
          id: "start",
          position: { x: 40, y: 120 },
        },
      ],
    };
    const diff = diffDefinitions(left, right);
    expect(diff.identical).toBe(true);
    expect(definitionsIdentical(left, right)).toBe(true);
    expect(diff.summary).toEqual({
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: 2,
      addedEdges: 0,
      removedEdges: 0,
      edgeChanges: 0,
      variableChanges: 0,
      inputChanges: 0,
      taskFieldChanges: 0,
      taskChanges: 0,
    });
    expect(diff.nodes.map((node) => [node.id, node.status])).toEqual([
      ["start", "unchanged"],
      ["write", "unchanged"],
    ]);
    expect(diff.edges).toHaveLength(1);
    expect(diff.edges[0]).toMatchObject({ status: "unchanged", display: "start → write" });
    expect(diff.variables.map((variable) => [variable.name, variable.status])).toEqual([
      ["env", "unchanged"],
    ]);
    expect(diff.inputs.map((input) => [input.name, input.status])).toEqual([
      ["greeting", "unchanged"],
    ]);
  });

  it("classifies added, removed, modified, and unchanged nodes with summary counts", () => {
    const diff = diffDefinitions(V1, V2);
    expect(diff.identical).toBe(false);
    expect(diff.summary).toEqual({
      added: 1,
      removed: 1,
      modified: 1,
      unchanged: 1,
      addedEdges: 1,
      removedEdges: 1,
      edgeChanges: 2,
      variableChanges: 3,
      inputChanges: 2,
      taskFieldChanges: 0,
      taskChanges: 5,
    });
    expect(diff.nodes.map((node) => [node.id, node.status])).toEqual([
      ["start", "unchanged"],
      ["write", "modified"],
      ["legacy", "removed"],
      ["notify", "added"],
    ]);

    const write = diff.nodes.find((node) => node.id === "write")!;
    expect(write.label).toBe("Write");
    expect(write.operator).toBe("bash");
    expect(write.fields.map((field) => field.path)).toEqual(["config.command", "position"]);
    const command = write.fields[0];
    expect(command.kind).toBe("lines");
    expect(command.label).toBe("command");
    expect(command.lines).toEqual([
      { type: "same", leftLine: 1, rightLine: 1, text: "echo v1" },
      { type: "same", leftLine: 2, rightLine: 2, text: "keep me" },
      { type: "remove", leftLine: 3, rightLine: null, text: "old line" },
      { type: "add", leftLine: null, rightLine: 3, text: "new line" },
      { type: "add", leftLine: null, rightLine: 4, text: "extra" },
    ]);
    const position = write.fields[1];
    expect(position.kind).toBe("json");
    expect(position.before).toEqual({ x: 340, y: 120 });
    expect(position.after).toEqual({ x: 420, y: 140 });
    expect(position.lines).toContainEqual({
      type: "remove",
      leftLine: 2,
      rightLine: null,
      text: '  "x": 340,',
    });
    expect(position.lines).toContainEqual({
      type: "add",
      leftLine: null,
      rightLine: 2,
      text: '  "x": 420,',
    });

    const legacy = diff.nodes.find((node) => node.id === "legacy")!;
    expect(legacy.before).toMatchObject({ id: "legacy", operator: "timedelta" });
    expect(legacy.after).toBeNull();
    expect(legacy.fields).toEqual([]);
    expect(legacy.snapshotLines.every((line) => line.type === "remove")).toBe(true);
    expect(legacy.snapshotLines.some((line) => line.text.includes('"seconds": 5'))).toBe(true);
    expect(legacy.snapshotLines.every((line) => line.rightLine === null)).toBe(true);

    const notify = diff.nodes.find((node) => node.id === "notify")!;
    expect(notify.before).toBeNull();
    expect(notify.after).toMatchObject({ id: "notify", label: "Notify", operator: "bash" });
    expect(notify.fields).toEqual([]);
    expect(notify.snapshotLines.every((line) => line.type === "add")).toBe(true);
    expect(notify.snapshotLines.some((line) => line.text.includes('"command": "echo notify"'))).toBe(true);

    const start = diff.nodes.find((node) => node.id === "start")!;
    expect(start.fields).toEqual([]);
    expect(start.status).toBe("unchanged");
  });

  it("lists added, removed, and unchanged edges in base-then-target order", () => {
    const diff = diffDefinitions(V1, V2);
    expect(diff.edges.map((edge) => [edge.status, edge.display])).toEqual([
      ["unchanged", "start → write"],
      ["removed", "start → legacy"],
      ["added", "write → notify"],
    ]);
  });

  it("treats a labeled branch edge change as one removed and one added edge", () => {
    const before = {
      nodes: [START_V1, { ...WRITE_V1, id: "check", operator: "branch" }, { ...WRITE_V1, id: "a" }],
      edges: [
        { source: "start", target: "check" },
        { source: "check", target: "a", label: "true" },
      ],
    };
    const after = {
      ...before,
      edges: [
        { source: "start", target: "check" },
        { source: "check", target: "a", label: "false" },
      ],
    };
    const diff = diffDefinitions(before, after);
    expect(diff.summary.addedEdges).toBe(1);
    expect(diff.summary.removedEdges).toBe(1);
    expect(diff.edges.filter((edge) => edge.status !== "unchanged").map((edge) => [edge.status, edge.display])).toEqual([
      ["removed", "check → a (true)"],
      ["added", "check → a (false)"],
    ]);
  });

  it("diffs task variables and input schema at task level", () => {
    const diff = diffDefinitions(V1, V2);
    expect(diff.variables.map((variable) => [variable.name, variable.status])).toEqual([
      ["env", "modified"],
      ["region", "removed"],
      ["debug", "added"],
    ]);
    const env = diff.variables[0];
    expect(env.lines).toEqual([
      { type: "remove", leftLine: 1, rightLine: null, text: "dev" },
      { type: "add", leftLine: null, rightLine: 1, text: "prod" },
    ]);
    expect(diff.variables[1].lines).toEqual([
      { type: "remove", leftLine: 1, rightLine: null, text: "eu" },
    ]);
    expect(diff.variables[2].lines).toEqual([
      { type: "add", leftLine: null, rightLine: 1, text: "true" },
    ]);

    expect(diff.inputs.map((input) => [input.name, input.status])).toEqual([
      ["greeting", "modified"],
      ["count", "added"],
    ]);
    const greeting = diff.inputs[0];
    expect(greeting.fields.map((field) => field.path)).toEqual(["inputs.greeting.required"]);
    expect(greeting.fields[0].lines).toEqual([
      { type: "remove", leftLine: 1, rightLine: null, text: "true" },
      { type: "add", leftLine: null, rightLine: 1, text: "false" },
    ]);
    const count = diff.inputs[1];
    expect(count.lines.every((line) => line.type === "add")).toBe(true);
    expect(count.lines.map((line) => line.text).join("\n")).toContain('"name": "count"');
    expect(count.lines.map((line) => line.text).join("\n")).toContain('"type": "number"');
  });

  it("reports field changes for non-config node properties and definition extras", () => {
    const before = {
      nodes: [{ ...WRITE_V1, display_name: "Write", description: "old note" }],
      edges: [],
      description: "Task A",
    };
    const after = {
      nodes: [
        {
          ...WRITE_V1,
          display_name: "Write rows",
          description: "new note",
          pass_output_to_downstream: true,
          trigger_rule: "all_done",
        },
      ],
      edges: [],
      description: "Task B",
    };
    const diff = diffDefinitions(before, after);
    expect(diff.identical).toBe(false);
    const node = diff.nodes[0];
    expect(node.status).toBe("modified");
    expect(node.fields.map((field) => field.path)).toEqual([
      "description",
      "display_name",
      "pass_output_to_downstream",
      "trigger_rule",
    ]);
    expect(node.fields.find((field) => field.label === "display_name")?.after).toBe("Write rows");
    expect(node.fields.find((field) => field.label === "pass_output_to_downstream")?.kind).toBe("json");
    expect(diff.taskFields).toHaveLength(1);
    expect(diff.taskFields[0]).toMatchObject({ path: "definition.description", label: "description" });
    expect(diff.summary.taskFieldChanges).toBe(1);
  });

  it("treats a multiline string under an arbitrary key as a line diff", () => {
    const before = { nodes: [{ ...WRITE_V1, config: { command: "echo hi", note: "a\nb" } }], edges: [] };
    const after = { nodes: [{ ...WRITE_V1, config: { command: "echo hi", note: "a\nc" } }], edges: [] };
    const diff = diffDefinitions(before, after);
    const field = diff.nodes[0].fields[0];
    expect(field.path).toBe("config.note");
    expect(field.kind).toBe("lines");
    expect(field.lines).toEqual([
      { type: "same", leftLine: 1, rightLine: 1, text: "a" },
      { type: "remove", leftLine: 2, rightLine: null, text: "b" },
      { type: "add", leftLine: null, rightLine: 2, text: "c" },
    ]);
  });

  it("never throws on malformed snapshots", () => {
    expect(diffDefinitions(null, undefined).identical).toBe(true);
    expect(diffDefinitions({ nodes: "bad", edges: [null, { source: "a" }], variables: [1] }, {}).summary).toMatchObject({
      added: 0,
      removed: 0,
      modified: 0,
      edgeChanges: 0,
    });
    expect(diffDefinitions({ nodes: [{ id: "x" }, { id: "x" }, { id: "" }] }, { nodes: [{ id: "x" }] }).identical).toBe(true);
  });
});

describe("buildFieldDiff", () => {
  it("returns null for equal values regardless of key order", () => {
    expect(buildFieldDiff("config.headers", "headers", { a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBeNull();
  });

  it("uses a line diff for multiline script, sql, and code fields", () => {
    const script = buildFieldDiff("config.script", "script", "etl/a.py", "etl/b.py")!;
    expect(script.kind).toBe("lines");
    expect(script.lines).toEqual([
      { type: "remove", leftLine: 1, rightLine: null, text: "etl/a.py" },
      { type: "add", leftLine: null, rightLine: 1, text: "etl/b.py" },
    ]);

    const sql = buildFieldDiff(
      "config.sql",
      "sql",
      "select id\nfrom orders\nwhere status = 'old'",
      "select id\nfrom orders\nwhere status = 'new'\nlimit 10",
    )!;
    expect(sql.kind).toBe("lines");
    expect(sql.lines).toEqual([
      { type: "same", leftLine: 1, rightLine: 1, text: "select id" },
      { type: "same", leftLine: 2, rightLine: 2, text: "from orders" },
      { type: "remove", leftLine: 3, rightLine: null, text: "where status = 'old'" },
      { type: "add", leftLine: null, rightLine: 3, text: "where status = 'new'" },
      { type: "add", leftLine: null, rightLine: 4, text: "limit 10" },
    ]);

    const code = buildFieldDiff("config.code", "code", "print('a')", "print('b')")!;
    expect(code.kind).toBe("lines");
    expect(code.lines.map((line) => line.type)).toEqual(["remove", "add"]);
  });

  it("uses pretty JSON lines for other changed fields", () => {
    const field = buildFieldDiff(
      "config.headers",
      "headers",
      [{ name: "X-Trace", value: "1" }],
      [{ name: "X-Trace", value: "2" }],
    )!;
    expect(field.kind).toBe("json");
    expect(field.before).toEqual([{ name: "X-Trace", value: "1" }]);
    expect(field.after).toEqual([{ name: "X-Trace", value: "2" }]);
    expect(field.lines).toContainEqual({
      type: "remove",
      leftLine: 4,
      rightLine: null,
      text: '    "value": "1"',
    });
    expect(field.lines).toContainEqual({
      type: "add",
      leftLine: null,
      rightLine: 4,
      text: '    "value": "2"',
    });
    const seconds = buildFieldDiff("config.seconds", "seconds", 30, 45)!;
    expect(seconds.kind).toBe("json");
    expect(seconds.lines).toEqual([
      { type: "remove", leftLine: 1, rightLine: null, text: "30" },
      { type: "add", leftLine: null, rightLine: 1, text: "45" },
    ]);
  });

  it("masks sensitive keys, headers, environment secrets, and variables", () => {
    expect(isSensitiveKey("api_token")).toBe(true);
    expect(isSensitiveKey("X-API-Key")).toBe(true);
    expect(isSensitiveKey("db_password")).toBe(true);
    expect(isSensitiveKey("max_retries")).toBe(false);
    expect(isSensitiveKey("display_name")).toBe(false);

    const token = buildFieldDiff("config.api_token", "api_token", "secret-old", "secret-new")!;
    expect(token.masked).toBe(true);
    expect(JSON.stringify(token)).not.toContain("secret-old");
    expect(JSON.stringify(token)).not.toContain("secret-new");
    expect(token.lines).toEqual([
      { type: "remove", leftLine: null, rightLine: null, text: "[redacted]" },
      { type: "add", leftLine: null, rightLine: null, text: "[redacted] (changed)" },
    ]);

    const headers = buildFieldDiff(
      "config.headers",
      "headers",
      [{ name: "Authorization", value: "Bearer old-token" }],
      [{ name: "Authorization", value: "Bearer new-token" }],
    )!;
    expect(headers.masked).toBe(true);
    expect(JSON.stringify(headers)).not.toContain("old-token");
    expect(JSON.stringify(headers)).not.toContain("new-token");
    expect(headers.lines.some((line) => line.text.includes("changed"))).toBe(true);

    const env = buildFieldDiff(
      "config.env",
      "env",
      { API_KEY: "old-secret-value", LOG_LEVEL: "info" },
      { API_KEY: "new-secret-value", LOG_LEVEL: "debug" },
    )!;
    expect(env.masked).toBe(true);
    const envText = JSON.stringify(env);
    expect(envText).not.toContain("old-secret-value");
    expect(envText).not.toContain("new-secret-value");
    expect(env.lines).toContainEqual({
      type: "same",
      leftLine: 2,
      rightLine: 2,
      text: '  "API_KEY": "[redacted]",',
    });
    expect(env.lines).toContainEqual({
      type: "remove",
      leftLine: 3,
      rightLine: null,
      text: '  "LOG_LEVEL": "info"',
    });
    expect(env.lines).toContainEqual({
      type: "add",
      leftLine: null,
      rightLine: 3,
      text: '  "LOG_LEVEL": "debug"',
    });

    const diff = diffDefinitions(
      {
        nodes: [{ ...WRITE_V1, config: { api_token: "top-secret-one" } }],
        edges: [],
        variables: [{ name: "db_password", value: "hunter2-old" }],
      },
      {
        nodes: [{ ...WRITE_V1, config: { api_token: "top-secret-two" } }],
        edges: [],
        variables: [{ name: "db_password", value: "hunter2-new" }],
      },
    );
    const serialized = JSON.stringify(diff);
    for (const secret of ["top-secret-one", "top-secret-two", "hunter2-old", "hunter2-new"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(diff.variables[0].masked).toBe(true);
    expect(diff.variables[0].status).toBe("modified");
  });

  it("masks camelCase secret keys and string-typed env values", () => {
    for (const key of [
      "accessToken",
      "refreshToken",
      "clientSecret",
      "apiKey",
      "privateKey",
      "webhookSecret",
      "APIKey",
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ["maxRetries", "displayName", "publicUrl", "tokenizer"]) {
      expect(isSensitiveKey(key), key).toBe(false);
    }

    const camelToken = buildFieldDiff(
      "config.accessToken",
      "accessToken",
      "camel-old-secret",
      "camel-new-secret",
    )!;
    expect(camelToken.masked).toBe(true);
    expect(JSON.stringify(camelToken)).not.toContain("camel-old-secret");
    expect(JSON.stringify(camelToken)).not.toContain("camel-new-secret");
    expect(camelToken.lines).toEqual([
      { type: "remove", leftLine: null, rightLine: null, text: "[redacted]" },
      { type: "add", leftLine: null, rightLine: null, text: "[redacted] (changed)" },
    ]);

    const beforeEnv = [
      "API_KEY=old-env-secret",
      "LOG_LEVEL=info",
      "export CLIENT_SECRET='old-client-secret'",
      "  accessToken=tok-old",
    ].join("\n");
    const afterEnv = [
      "API_KEY=new-env-secret",
      "LOG_LEVEL=debug",
      "export CLIENT_SECRET='new-client-secret'",
      "  accessToken=tok-new",
    ].join("\n");
    const env = buildFieldDiff("config.env", "env", beforeEnv, afterEnv)!;
    expect(env.masked).toBe(true);
    expect(env.kind).toBe("lines");
    const envText = JSON.stringify(env);
    for (const secret of [
      "old-env-secret",
      "new-env-secret",
      "old-client-secret",
      "new-client-secret",
      "tok-old",
      "tok-new",
    ]) {
      expect(envText).not.toContain(secret);
    }
    expect(env.after).toBe(
      [
        "API_KEY=[redacted]",
        "LOG_LEVEL=debug",
        "export CLIENT_SECRET=[redacted]",
        "  accessToken=[redacted]",
      ].join("\n"),
    );
    expect(env.lines).toContainEqual({
      type: "same",
      leftLine: 1,
      rightLine: 1,
      text: "API_KEY=[redacted]",
    });
    expect(env.lines).toContainEqual({
      type: "remove",
      leftLine: 2,
      rightLine: null,
      text: "LOG_LEVEL=info",
    });
    expect(env.lines).toContainEqual({
      type: "add",
      leftLine: null,
      rightLine: 2,
      text: "LOG_LEVEL=debug",
    });

    const onlySecretChanged = buildFieldDiff(
      "config.env",
      "env",
      "API_KEY=first-secret\nLOG_LEVEL=info",
      "API_KEY=second-secret\nLOG_LEVEL=info",
    )!;
    expect(onlySecretChanged.masked).toBe(true);
    expect(JSON.stringify(onlySecretChanged)).not.toContain("first-secret");
    expect(JSON.stringify(onlySecretChanged)).not.toContain("second-secret");
    expect(onlySecretChanged.lines).toContainEqual({
      type: "add",
      leftLine: null,
      rightLine: null,
      text: "[redacted] (changed)",
    });

    const snapshotDiff = diffDefinitions(
      {
        nodes: [{ ...START_V1, config: { env: "API_KEY=snapshot-old-secret\nMODE=dev" } }],
        edges: [],
      },
      {
        nodes: [{ ...START_V1, config: { env: "API_KEY=snapshot-new-secret\nMODE=prod" } }],
        edges: [],
      },
    );
    const snapshotText = JSON.stringify(snapshotDiff);
    expect(snapshotText).not.toContain("snapshot-old-secret");
    expect(snapshotText).not.toContain("snapshot-new-secret");
    expect(snapshotText).toContain("API_KEY=[redacted]");
  });

  it("redacts a sensitive input field default even when the snapshot is malformed", () => {
    const diff = diffDefinitions(
      {
        nodes: [
          {
            ...START_V1,
            inputs: [
              { name: "token", type: "string", required: true, sensitive: true, default: "leak-one" },
            ],
          },
        ],
        edges: [],
      },
      {
        nodes: [
          {
            ...START_V1,
            inputs: [
              { name: "token", type: "string", required: false, sensitive: true, default: "leak-two" },
            ],
          },
        ],
        edges: [],
      },
    );
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain("leak-one");
    expect(serialized).not.toContain("leak-two");
    expect(diff.inputs[0].status).toBe("modified");
    expect(diff.inputs[0].before?.default).toBe("[redacted]");
    const defaultField = diff.inputs[0].fields.find(
      (field) => field.path === "inputs.token.default",
    );
    expect(defaultField).toMatchObject({
      label: "default",
      masked: true,
      before: "[redacted]",
      after: "[redacted]",
    });
    expect(defaultField?.lines).toEqual([
      { type: "remove", leftLine: null, rightLine: null, text: "[redacted]" },
      { type: "add", leftLine: null, rightLine: null, text: "[redacted] (changed)" },
    ]);
    expect(diff.inputs[0].lines.map((line) => line.text)).toContain(
      "default: [redacted] (changed)",
    );
  });

  it("redacts the previous default when an input toggles sensitive on", () => {
    const diff = diffDefinitions(
      {
        nodes: [
          {
            ...START_V1,
            inputs: [
              {
                name: "token",
                type: "string",
                required: true,
                sensitive: false,
                default: "old-plain-secret",
              },
            ],
          },
        ],
        edges: [],
      },
      {
        nodes: [
          {
            ...START_V1,
            inputs: [
              {
                name: "token",
                type: "string",
                required: true,
                sensitive: true,
                default: "new-plain-secret",
              },
            ],
          },
        ],
        edges: [],
      },
    );
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain("old-plain-secret");
    expect(serialized).not.toContain("new-plain-secret");
    const input = diff.inputs[0];
    expect(input.before?.default).toBe("[redacted]");
    expect(input.after?.default).toBe("[redacted]");
    const defaultField = input.fields.find(
      (field) => field.path === "inputs.token.default",
    );
    expect(defaultField).toMatchObject({
      label: "default",
      masked: true,
      before: "[redacted]",
      after: "[redacted]",
    });
    expect(defaultField?.lines).toEqual([
      { type: "remove", leftLine: null, rightLine: null, text: "[redacted]" },
      { type: "add", leftLine: null, rightLine: null, text: "[redacted] (changed)" },
    ]);
    expect(input.lines.map((line) => line.text)).toEqual([
      "default: [redacted]",
      "default: [redacted] (changed)",
    ]);
    expect(input.fields.find((field) => field.path === "inputs.token.sensitive")).toMatchObject({
      before: false,
      after: true,
    });
  });

  it("masks env prefixes, comments, and Authorization Bearer lines", () => {
    const beforeEnv = [
      "env API_KEY=old-env-prefixed",
      "# API_KEY=old-comment-secret",
      "Authorization: Bearer old-bearer-token",
      "LOG_LEVEL=info",
    ].join("\n");
    const afterEnv = [
      "env API_KEY=new-env-prefixed",
      "# API_KEY=new-comment-secret",
      "Authorization: Bearer new-bearer-token",
      "LOG_LEVEL=debug",
    ].join("\n");
    const env = buildFieldDiff("config.env", "env", beforeEnv, afterEnv)!;
    expect(env.masked).toBe(true);
    const serialized = JSON.stringify(env);
    for (const secret of [
      "old-env-prefixed",
      "new-env-prefixed",
      "old-comment-secret",
      "new-comment-secret",
      "old-bearer-token",
      "new-bearer-token",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(env.after).toBe(
      [
        "env API_KEY=[redacted]",
        "# API_KEY=[redacted]",
        "Authorization: [redacted]",
        "LOG_LEVEL=debug",
      ].join("\n"),
    );
    expect(env.lines).toContainEqual({
      type: "remove",
      leftLine: 4,
      rightLine: null,
      text: "LOG_LEVEL=info",
    });
  });

  it("masks export -n, set, and case-insensitive env prefixes", () => {
    const beforeEnv = [
      "export -n API_KEY=old-export-n-secret",
      "set CLIENT_SECRET=old-set-secret",
      "ENV X_AUTH_TOKEN=old-upper-env-secret",
      "Env DB_PASSWORD=old-mixed-env-secret",
      "export -n LOG_LEVEL=info",
    ].join("\n");
    const afterEnv = [
      "export -n API_KEY=new-export-n-secret",
      "set CLIENT_SECRET=new-set-secret",
      "ENV X_AUTH_TOKEN=new-upper-env-secret",
      "Env DB_PASSWORD=new-mixed-env-secret",
      "export -n LOG_LEVEL=debug",
    ].join("\n");
    const env = buildFieldDiff("config.env", "env", beforeEnv, afterEnv)!;
    expect(env.masked).toBe(true);
    const serialized = JSON.stringify(env);
    for (const secret of [
      "old-export-n-secret",
      "new-export-n-secret",
      "old-set-secret",
      "new-set-secret",
      "old-upper-env-secret",
      "new-upper-env-secret",
      "old-mixed-env-secret",
      "new-mixed-env-secret",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(env.after).toBe(
      [
        "export -n API_KEY=[redacted]",
        "set CLIENT_SECRET=[redacted]",
        "ENV X_AUTH_TOKEN=[redacted]",
        "Env DB_PASSWORD=[redacted]",
        "export -n LOG_LEVEL=debug",
      ].join("\n"),
    );
  });

  it("masks long # separator lines in linear time without regex backtracking", () => {
    const separator = "#".repeat(40);
    const before = `${separator}\nX=1\nAPI_KEY=old-separator-secret`;
    const after = `${separator}\nX=1\nAPI_TOKEN=new-separator-secret`;

    const startedAt = performance.now();
    const env = buildFieldDiff("config.env", "env", before, after)!;
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(200);
    expect(env.masked).toBe(true);
    expect(env.before).toBe(`${separator}\nX=1\nAPI_KEY=[redacted]`);
    expect(env.after).toBe(`${separator}\nX=1\nAPI_TOKEN=[redacted]`);
    expect(JSON.stringify(env)).not.toContain("old-separator-secret");
    expect(JSON.stringify(env)).not.toContain("new-separator-secret");

    const longSeparator = "#".repeat(2000);
    const longStartedAt = performance.now();
    const longEnv = buildFieldDiff(
      "config.env",
      "env",
      `${longSeparator}\nX=1`,
      `${longSeparator}\nX=2`,
    )!;
    expect(performance.now() - longStartedAt).toBeLessThan(200);
    expect(longEnv.after).toBe(`${longSeparator}\nX=2`);
  });
});

describe("node snapshot redaction", () => {
  const SENSITIVE_NODE = {
    id: "call_api",
    display_name: "Call API",
    operator: "http",
    pass_output_to_downstream: false,
    config: {
      api_token: "added-api-secret",
      headers: [
        { name: "Authorization", value: "Bearer added-bearer-secret" },
        { name: "X-Trace", value: "trace-1" },
      ],
      env: { API_KEY: "added-env-secret", LOG_LEVEL: "info" },
    },
    inputs: [
      {
        name: "password",
        type: "string",
        required: true,
        sensitive: true,
        default: "input-leak-secret",
      },
    ],
    position: { x: 10, y: 20 },
  };
  const SECRETS = [
    "added-api-secret",
    "added-bearer-secret",
    "added-env-secret",
    "input-leak-secret",
  ];

  it("masks api_token, Authorization header, env secret, and sensitive input in an added node snapshot", () => {
    const diff = diffDefinitions(
      { nodes: [START_V1], edges: [] },
      { nodes: [START_V1, SENSITIVE_NODE], edges: [] },
    );
    const added = diff.nodes.find((node) => node.id === "call_api")!;
    expect(added.status).toBe("added");
    expect(added.snapshotLines.length).toBeGreaterThan(0);
    expect(added.snapshotLines.every((line) => line.type === "add")).toBe(true);
    expect(added.snapshotLines.every((line) => line.leftLine === null)).toBe(true);

    const serialized = JSON.stringify(diff);
    for (const secret of SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    const text = added.snapshotLines.map((line) => line.text).join("\n");
    expect(text).toContain('"api_token": "[redacted]"');
    expect(text).toContain('"name": "Authorization"');
    expect(text).toContain('"value": "[redacted]"');
    expect(text).toContain('"API_KEY": "[redacted]"');
    expect(text).toContain('"LOG_LEVEL": "info"');
    expect(text).toContain('"name": "X-Trace"');
    expect(text).toContain('"value": "trace-1"');
    expect(text).toContain('"default": "[redacted]"');
    expect(text).toContain('"display_name": "Call API"');
  });

  it("masks the same secrets in a removed node snapshot", () => {
    const diff = diffDefinitions(
      { nodes: [START_V1, SENSITIVE_NODE], edges: [] },
      { nodes: [START_V1], edges: [] },
    );
    const removed = diff.nodes.find((node) => node.id === "call_api")!;
    expect(removed.status).toBe("removed");
    expect(removed.snapshotLines.length).toBeGreaterThan(0);
    expect(removed.snapshotLines.every((line) => line.type === "remove")).toBe(true);
    expect(removed.snapshotLines.every((line) => line.rightLine === null)).toBe(true);

    const serialized = JSON.stringify(diff);
    for (const secret of SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    const text = removed.snapshotLines.map((line) => line.text).join("\n");
    expect(text).toContain('"api_token": "[redacted]"');
    expect(text).toContain('"name": "Authorization"');
    expect(text).toContain('"value": "[redacted]"');
    expect(text).toContain('"API_KEY": "[redacted]"');
    expect(text).toContain('"LOG_LEVEL": "info"');
    expect(text).toContain('"default": "[redacted]"');
  });
});

describe("serialization helpers", () => {
  it("sorts object keys canonically for stable equality", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(canonicalJson(undefined)).toBe("undefined");
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson([1, undefined, 2])).toBe("[1,null,2]");
    expect(prettyJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}');
  });
});

describe("sensitive key normalization", () => {
  function referenceNormalizeSensitiveKey(key: string): string {
    return key
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  }

  it("keeps the exact outputs for existing camelCase and snake_case keys", () => {
    const expected = {
      APIKey: "API_Key",
      apiToken: "api_Token",
      accessKeyId: "access_Key_Id",
      HTTPPassword: "HTTP_Password",
      SECRET: "SECRET",
      X_Api_Key: "X_Api_Key",
      api_token: "api_token",
      maxRetries: "max_Retries",
      clientID: "client_ID",
      APIKeyToken: "API_Key_Token",
    };
    for (const [key, normalized] of Object.entries(expected)) {
      expect(normalizeSensitiveKey(key), key).toBe(normalized);
      expect(normalizeSensitiveKey(key), key).toBe(referenceNormalizeSensitiveKey(key));
    }
    for (const key of ["APIKey", "apiToken", "accessKeyId", "HTTPPassword", "SECRET"]) {
      expect(normalizeSensitiveKey(key), key).toBe(referenceNormalizeSensitiveKey(key));
    }
  });

  it("matches the previous two-regex normalization for every short mixed-case key", () => {
    const alphabet = ["A", "B", "a", "b", "1", "_"];
    const mismatches: Array<{ key: string; actual: string; expected: string }> = [];
    let checked = 0;
    const walk = (prefix: string, remaining: number): void => {
      if (prefix.length > 0) {
        const actual = normalizeSensitiveKey(prefix);
        const expected = referenceNormalizeSensitiveKey(prefix);
        checked += 1;
        if (actual !== expected) mismatches.push({ key: prefix, actual, expected });
      }
      if (remaining === 0) return;
      for (const char of alphabet) walk(prefix + char, remaining - 1);
    };
    walk("", 4);
    expect(checked).toBe(1554);
    expect(mismatches).toEqual([]);
  });

  it("normalizes long uppercase runs in linear time", () => {
    const longUpper = "A".repeat(50_000);
    const started = performance.now();
    const sensitive = isSensitiveKey(longUpper);
    const elapsed = performance.now() - started;
    expect(sensitive).toBe(false);
    expect(elapsed).toBeLessThan(50);

    const longMixed = `${"A".repeat(50_000)}b`;
    const mixedStarted = performance.now();
    const normalized = normalizeSensitiveKey(longMixed);
    const mixedElapsed = performance.now() - mixedStarted;
    expect(normalized).toBe(`${"A".repeat(49_999)}_Ab`);
    expect(mixedElapsed).toBeLessThan(50);
  });
});
