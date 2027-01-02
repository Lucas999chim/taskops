import { describe, expect, it } from "vitest";

import {
  exportFilename,
  explainTransferError,
  filenameFromDisposition,
  parseImportDocumentText,
  readEnvironmentNotes,
  readImportResult,
  readWarnings,
  slugifyTaskName,
} from "@/lib/taskTransfer";

describe("task export filename helpers", () => {
  it("slugifies ASCII names and falls back for non-ASCII names", () => {
    expect(slugifyTaskName("Prod Sync")).toBe("prod-sync");
    expect(exportFilename("Prod Sync")).toBe("prod-sync.taskops.json");
    expect(exportFilename("  My_Task!! / v2  ")).toBe("my-task-v2.taskops.json");
    expect(exportFilename("每日同步任務")).toBe("task.taskops.json");
    expect(slugifyTaskName("!!!")).toBe("task");
    expect(slugifyTaskName("a".repeat(120))).toHaveLength(80);
  });

  it("reads the download filename from Content-Disposition", () => {
    expect(filenameFromDisposition('attachment; filename="prod-sync.taskops.json"')).toBe(
      "prod-sync.taskops.json",
    );
    expect(filenameFromDisposition("attachment; filename=plain.taskops.json")).toBe(
      "plain.taskops.json",
    );
    expect(
      filenameFromDisposition("attachment; filename*=UTF-8''%E6%AF%8F%E6%97%A5.taskops.json"),
    ).toBe("每日.taskops.json");
    expect(filenameFromDisposition(null)).toBeNull();
    expect(filenameFromDisposition('attachment; filename=""')).toBeNull();
  });
});

describe("parseImportDocumentText", () => {
  it("explains empty and malformed input", () => {
    expect(parseImportDocumentText("   ").ok).toBe(false);
    const broken = parseImportDocumentText("{not json");
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.error).toContain("valid JSON");
    expect(parseImportDocumentText("[]").ok).toBe(false);
    expect(parseImportDocumentText('"text"').ok).toBe(false);
  });

  it("extracts the suggested name and graph counts", () => {
    const parsed = parseImportDocumentText(
      JSON.stringify({
        schema_version: 1,
        task: { name: "Prod Sync" },
        definition: {
          nodes: [{ id: "a" }, { id: "b" }],
          edges: [{ source: "a", target: "b" }],
        },
        connection_refs: {},
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.suggestedName).toBe("Prod Sync");
    expect(parsed.value.nodeCount).toBe(2);
    expect(parsed.value.edgeCount).toBe(1);
    expect(parsed.value.document.schema_version).toBe(1);
  });

  it("tolerates missing task or definition blocks for backend validation", () => {
    const parsed = parseImportDocumentText('{"schema_version": 2}');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.suggestedName).toBe("");
    expect(parsed.value.nodeCount).toBeNull();
    expect(parsed.value.edgeCount).toBeNull();
  });
});

describe("import result readers", () => {
  it("normalizes warnings and ignores malformed rows", () => {
    expect(
      readWarnings({
        missing_connections: [
          { node_id: "db", field: "data_source", kind: "data_source", name: "Prod DB" },
          { node_id: "bad" },
        ],
        missing_tasks: [
          { node_id: "trig", field: "target_dag_id", name: "Child Task" },
          { node_id: "bad" },
        ],
        missing_variables: [
          { node_id: "sh", key: "API_HOST" },
          { key: "NO_NODE" },
        ],
        missing_plugins: [
          { node_id: "custom", operator: "acme_op" },
          { node_id: "bad" },
        ],
      }),
    ).toEqual({
      missing_connections: [
        { node_id: "db", field: "data_source", kind: "data_source", name: "Prod DB" },
      ],
      missing_tasks: [
        { node_id: "trig", field: "target_dag_id", name: "Child Task" },
      ],
      missing_variables: [{ node_id: "sh", key: "API_HOST" }],
      missing_plugins: [{ node_id: "custom", operator: "acme_op" }],
    });
    expect(readWarnings(null)).toEqual({
      missing_connections: [],
      missing_tasks: [],
      missing_variables: [],
      missing_plugins: [],
    });
    expect(
      readEnvironmentNotes({
        file_paths: [
          { node_id: "py", field: "script", path: "jobs/run.py" },
          { node_id: "bad" },
        ],
        run_as_user: "taskrunner",
        failure_alerts: {
          alert_on_failure: true,
          email_to_count: 2,
          email_cc_count: 1,
          email_bcc_count: 0,
          has_webhook_path: true,
        },
      }),
    ).toEqual({
      file_paths: [{ node_id: "py", field: "script", path: "jobs/run.py" }],
      run_as_user: "taskrunner",
      failure_alerts: {
        alert_on_failure: true,
        email_to_count: 2,
        email_cc_count: 1,
        email_bcc_count: 0,
        has_webhook_path: true,
      },
    });
    expect(readEnvironmentNotes(null)).toEqual({
      file_paths: [],
      run_as_user: null,
      failure_alerts: {
        alert_on_failure: false,
        email_to_count: 0,
        email_cc_count: 0,
        email_bcc_count: 0,
        has_webhook_path: false,
      },
    });
  });

  it("reads a dry-run preview and a committed import result", () => {
    const preview = readImportResult({
      dry_run: true,
      name: "Imported",
      description: null,
      concurrency: 2,
      pass_output_to_downstream: true,
      folder_id: 4,
      published: false,
      schedule_enabled: false,
      nodes_count: 3,
      edges_count: 2,
      matched_connections: 1,
      permissions: ["task.edit", 7],
      warnings: {
        missing_connections: [
          { node_id: "db", field: "data_source", kind: "data_source", name: "Gone DB" },
        ],
      },
      definition: { nodes: [], edges: [] },
    });
    expect(preview).not.toBeNull();
    expect(preview?.id).toBeNull();
    expect(preview?.nodes_count).toBe(3);
    expect(preview?.matched_connections).toBe(1);
    expect(preview?.permissions).toEqual(["task.edit"]);
    expect(preview?.warnings.missing_connections).toHaveLength(1);

    const committed = readImportResult({
      dry_run: false,
      id: 12,
      name: "Imported",
      nodes_count: 1,
      warnings: { missing_connections: [] },
    });
    expect(committed?.id).toBe(12);
    expect(committed?.dry_run).toBe(false);
    expect(committed?.edges_count).toBe(0);

    expect(readImportResult(null)).toBeNull();
    expect(readImportResult({ name: "Missing count" })).toBeNull();
  });
});

describe("explainTransferError", () => {
  it("turns API errors into actionable messages", () => {
    expect(explainTransferError({ detail: "dag name already exists" }, 409, "clone")).toContain(
      "different name",
    );
    expect(
      explainTransferError({ detail: "task.edit on the target folder is required" }, 403, "import"),
    ).toBe("You need task.edit on the target folder.");
    expect(explainTransferError({ detail: "forbidden" }, 403, "clone")).toBe(
      "You do not have permission to do that.",
    );
    expect(explainTransferError({ detail: "folder not found" }, 404, "import")).toBe(
      "Target folder not found.",
    );
    expect(explainTransferError({ detail: "schema_version must be 1" }, 422, "import")).toBe(
      "schema_version must be 1",
    );
    expect(explainTransferError(null, 500, "import")).toBe(
      "Request failed (500). Try again.",
    );
  });
});
