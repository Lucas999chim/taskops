import { apiFetch } from "@/lib/api";

export type TransferWarning = {
  node_id: string;
  field: string;
  kind: string;
  name: string;
};

export type MissingTaskWarning = {
  node_id: string;
  field: string;
  name: string;
};

export type MissingVariableWarning = {
  node_id: string;
  key: string;
};

export type MissingPluginWarning = {
  node_id: string;
  operator: string;
};

export type TransferWarnings = {
  missing_connections: TransferWarning[];
  missing_tasks: MissingTaskWarning[];
  missing_variables: MissingVariableWarning[];
  missing_plugins: MissingPluginWarning[];
};

export type EnvironmentFilePathNote = {
  node_id: string;
  field: string;
  path: string;
};

export type EnvironmentFailureAlertsNote = {
  alert_on_failure: boolean;
  email_to_count: number;
  email_cc_count: number;
  email_bcc_count: number;
  has_webhook_path: boolean;
};

export type EnvironmentNotes = {
  file_paths: EnvironmentFilePathNote[];
  run_as_user: string | null;
  failure_alerts: EnvironmentFailureAlertsNote;
};

export type ImportPreview = {
  id: number | null;
  dry_run: boolean;
  name: string;
  description: string | null;
  concurrency: number;
  pass_output_to_downstream: boolean;
  folder_id: number | null;
  published: boolean;
  schedule_enabled: boolean;
  nodes_count: number;
  edges_count: number;
  matched_connections: number;
  permissions: string[];
  warnings: TransferWarnings;
  environment_notes: EnvironmentNotes;
  definition: unknown;
};

export type TaskFolderOption = {
  id: number;
  name: string;
  can_create_task?: boolean;
};

export type ParsedImportDocument = {
  document: Record<string, unknown>;
  suggestedName: string;
  nodeCount: number | null;
  edgeCount: number | null;
};

export type ParseImportResult =
  | { ok: true; value: ParsedImportDocument }
  | { ok: false; error: string };

/** ASCII slug shared with the backend download filename (`<slug>.taskops.json`). */
export function slugifyTaskName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug || "task";
}

export function exportFilename(name: string): string {
  return `${slugifyTaskName(name)}.taskops.json`;
}

export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const match = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(header);
  if (!match) return null;
  const raw = match[1].trim().replace(/^"|"$/g, "");
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseImportDocumentText(text: string): ParseImportResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: "Paste exported task JSON or choose a .taskops.json file." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "This is not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "The imported JSON must be an object." };
  }
  const document = parsed as Record<string, unknown>;
  const task =
    document.task && typeof document.task === "object" && !Array.isArray(document.task)
      ? (document.task as Record<string, unknown>)
      : null;
  const suggestedName = task && typeof task.name === "string" ? task.name : "";
  let nodeCount: number | null = null;
  let edgeCount: number | null = null;
  const definition =
    document.definition &&
    typeof document.definition === "object" &&
    !Array.isArray(document.definition)
      ? (document.definition as Record<string, unknown>)
      : null;
  if (definition) {
    if (Array.isArray(definition.nodes)) nodeCount = definition.nodes.length;
    if (Array.isArray(definition.edges)) edgeCount = definition.edges.length;
  }
  return {
    ok: true,
    value: { document, suggestedName, nodeCount, edgeCount },
  };
}

export function readWarnings(value: unknown): TransferWarnings {
  const missingConnections: TransferWarning[] = [];
  const missingTasks: MissingTaskWarning[] = [];
  const missingVariables: MissingVariableWarning[] = [];
  const missingPlugins: MissingPluginWarning[] = [];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.missing_connections)) {
      for (const item of obj.missing_connections) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (
          typeof row.node_id === "string" &&
          typeof row.field === "string" &&
          typeof row.kind === "string" &&
          typeof row.name === "string"
        ) {
          missingConnections.push({
            node_id: row.node_id,
            field: row.field,
            kind: row.kind,
            name: row.name,
          });
        }
      }
    }
    if (Array.isArray(obj.missing_tasks)) {
      for (const item of obj.missing_tasks) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (
          typeof row.node_id === "string" &&
          typeof row.field === "string" &&
          typeof row.name === "string"
        ) {
          missingTasks.push({
            node_id: row.node_id,
            field: row.field,
            name: row.name,
          });
        }
      }
    }
    if (Array.isArray(obj.missing_variables)) {
      for (const item of obj.missing_variables) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.node_id === "string" && typeof row.key === "string") {
          missingVariables.push({
            node_id: row.node_id,
            key: row.key,
          });
        }
      }
    }
    if (Array.isArray(obj.missing_plugins)) {
      for (const item of obj.missing_plugins) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (typeof row.node_id === "string" && typeof row.operator === "string") {
          missingPlugins.push({
            node_id: row.node_id,
            operator: row.operator,
          });
        }
      }
    }
  }
  return {
    missing_connections: missingConnections,
    missing_tasks: missingTasks,
    missing_variables: missingVariables,
    missing_plugins: missingPlugins,
  };
}

export function readEnvironmentNotes(value: unknown): EnvironmentNotes {
  const filePaths: EnvironmentFilePathNote[] = [];
  let runAsUser: string | null = null;
  const failureAlerts: EnvironmentFailureAlertsNote = {
    alert_on_failure: false,
    email_to_count: 0,
    email_cc_count: 0,
    email_bcc_count: 0,
    has_webhook_path: false,
  };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.file_paths)) {
      for (const item of obj.file_paths) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (
          typeof row.node_id === "string" &&
          typeof row.field === "string" &&
          typeof row.path === "string"
        ) {
          filePaths.push({
            node_id: row.node_id,
            field: row.field,
            path: row.path,
          });
        }
      }
    }
    if (typeof obj.run_as_user === "string" && obj.run_as_user.trim() !== "") {
      runAsUser = obj.run_as_user.trim();
    }
    if (
      obj.failure_alerts &&
      typeof obj.failure_alerts === "object" &&
      !Array.isArray(obj.failure_alerts)
    ) {
      const alerts = obj.failure_alerts as Record<string, unknown>;
      failureAlerts.alert_on_failure = alerts.alert_on_failure === true;
      failureAlerts.email_to_count =
        typeof alerts.email_to_count === "number" && alerts.email_to_count >= 0
          ? alerts.email_to_count
          : 0;
      failureAlerts.email_cc_count =
        typeof alerts.email_cc_count === "number" && alerts.email_cc_count >= 0
          ? alerts.email_cc_count
          : 0;
      failureAlerts.email_bcc_count =
        typeof alerts.email_bcc_count === "number" && alerts.email_bcc_count >= 0
          ? alerts.email_bcc_count
          : 0;
      failureAlerts.has_webhook_path = alerts.has_webhook_path === true;
    }
  }
  return {
    file_paths: filePaths,
    run_as_user: runAsUser,
    failure_alerts: failureAlerts,
  };
}

export function readImportResult(body: unknown): ImportPreview | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as Record<string, unknown>;
  if (typeof row.name !== "string" || typeof row.nodes_count !== "number") return null;
  return {
    id: typeof row.id === "number" ? row.id : null,
    dry_run: row.dry_run === true,
    name: row.name,
    description: typeof row.description === "string" ? row.description : null,
    concurrency: typeof row.concurrency === "number" ? row.concurrency : 1,
    pass_output_to_downstream: row.pass_output_to_downstream === true,
    folder_id: typeof row.folder_id === "number" ? row.folder_id : null,
    published: row.published === true,
    schedule_enabled: row.schedule_enabled === true,
    nodes_count: row.nodes_count,
    edges_count: typeof row.edges_count === "number" ? row.edges_count : 0,
    matched_connections:
      typeof row.matched_connections === "number" ? row.matched_connections : 0,
    permissions: Array.isArray(row.permissions)
      ? row.permissions.filter((item): item is string => typeof item === "string")
      : [],
    warnings: readWarnings(row.warnings),
    environment_notes: readEnvironmentNotes(row.environment_notes),
    definition: row.definition,
  };
}

function readDetail(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("detail" in body)) return null;
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const message = (detail as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return null;
}

export function explainTransferError(
  body: unknown,
  status: number,
  mode: "import" | "clone" | "export",
): string {
  const detail = readDetail(body);
  if (status === 409) {
    return "A task with this name already exists. Enter a different name.";
  }
  if (status === 403) {
    if (detail === "task.edit on the target folder is required") {
      return "You need task.edit on the target folder.";
    }
    return "You do not have permission to do that.";
  }
  if (status === 404) {
    if (detail === "folder not found") return "Target folder not found.";
    if (detail === "dag not found") return "Task not found.";
    if (detail === "active version not found") {
      return "This task has no published version to export or clone.";
    }
    if (detail === "draft definition not found" || detail === "draft not found") {
      return "This task has no saved draft.";
    }
    return detail ?? "Not found.";
  }
  if (detail) return detail;
  if (mode === "export") return `Export failed (${status}).`;
  return status >= 500 ? `Request failed (${status}). Try again.` : `Request failed (${status}).`;
}

export async function downloadTaskExport(
  dagId: number,
  fallbackName: string,
): Promise<void> {
  const response = await apiFetch(`/dags/${dagId}/export`);
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    throw new Error(explainTransferError(body, response.status, "export"));
  }
  const filename =
    filenameFromDisposition(response.headers.get("content-disposition")) ??
    exportFilename(fallbackName);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
