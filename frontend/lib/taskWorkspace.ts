/** Folder > Task explorer and run-log shapes for the /tasks workspace. */

export type TaskStatusTone = "success" | "failed" | "running" | "queued";

export type ExplorerRun = {
  id: number;
  status: string;
  created_at: string | null;
};

export type ExplorerTask = {
  id: number;
  name: string;
  folder_id: number | null;
  folder_name?: string | null;
  is_enabled?: boolean;
  published?: boolean;
  schedule_enabled?: boolean;
  latest_run?: ExplorerRun | null;
};

export type ExplorerFolder = {
  id: number;
  name: string;
  can_create_task?: boolean;
};

export type ExplorerGroup = {
  id: number | null;
  name: string;
  canCreateTask: boolean;
  tasks: ExplorerTask[];
};

const STATUS_RANK: Record<TaskStatusTone, number> = {
  running: 0,
  failed: 1,
  success: 2,
  queued: 3,
};

/**
 * The master enable switch only sends its own field so a stale local
 * concurrency value can never overwrite another editor's change.
 */
export function taskEnabledPatch(next: boolean): { is_enabled: boolean } {
  return { is_enabled: next };
}

/** Latest-run dot colour: green success, red failed, blue running, grey else. */
export function taskStatusTone(status: string | null | undefined): TaskStatusTone {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return "failed";
    case "running":
    case "queued":
      return status;
    default:
      return "queued";
  }
}

export function statusToneClass(tone: TaskStatusTone): string {
  switch (tone) {
    case "success":
      return "bg-[var(--tone-success-dot)]";
    case "failed":
      return "bg-[var(--tone-failed-dot)]";
    case "running":
      return "bg-[var(--tone-running-dot)]";
    case "queued":
      return "bg-[var(--tone-queued-dot)]";
  }
}

function needleOf(keyword: string): string {
  return keyword.trim().toLowerCase();
}

/** Groups tasks by folder, newest activity first, with an Unassigned group. */
export function buildExplorerTree(
  tasks: ExplorerTask[],
  folders: ExplorerFolder[],
  keyword: string,
): ExplorerGroup[] {
  const needle = needleOf(keyword);
  const matches = (task: ExplorerTask) =>
    needle === "" ||
    task.name.toLowerCase().includes(needle) ||
    String(task.id).includes(needle);

  const byFolder = new Map<number, ExplorerTask[]>();
  const loose: ExplorerTask[] = [];
  for (const task of tasks) {
    if (task.folder_id === null) {
      loose.push(task);
      continue;
    }
    const bucket = byFolder.get(task.folder_id);
    if (bucket) bucket.push(task);
    else byFolder.set(task.folder_id, [task]);
  }

  const groups: ExplorerGroup[] = [];
  for (const folder of [...folders].sort((a, b) => a.name.localeCompare(b.name))) {
    const owned = byFolder.get(folder.id) ?? [];
    const folderMatches = needle !== "" && folder.name.toLowerCase().includes(needle);
    const visible = folderMatches ? owned : owned.filter(matches);
    if (needle !== "" && visible.length === 0 && !folderMatches) continue;
    groups.push({
      id: folder.id,
      name: folder.name,
      canCreateTask: folder.can_create_task === true,
      tasks: [...visible].sort(compareTasks),
    });
  }
  const looseVisible = needle === "" || "unassigned".includes(needle)
    ? loose
    : loose.filter(matches);
  if (looseVisible.length > 0 || (needle === "" && folders.length === 0 && loose.length === 0)) {
    groups.push({
      id: null,
      name: "Unassigned",
      canCreateTask: false,
      tasks: [...looseVisible].sort(compareTasks),
    });
  }
  return groups;
}

type Foldered = {
  id: number;
  folder_id: number | null;
  folder_name?: string | null;
};

/**
 * Apply a successful or optimistic folder move to a task list.
 *
 * The explorer reads ``folder_id`` while the selected task header reads
 * ``detail.folder_name``; both must change together so the badge beside the
 * task name never waits for a page refresh.
 */
export function withTaskFolder<T extends Foldered>(
  rows: T[],
  taskId: number,
  folderId: number | null,
  folderName: string | null,
): T[] {
  return rows.map((row) =>
    row.id === taskId ? { ...row, folder_id: folderId, folder_name: folderName } : row,
  );
}

/** The single selected task's version of `withTaskFolder`. */
export function oneTaskWithFolder<T extends Foldered>(
  task: T | null,
  taskId: number,
  folderId: number | null,
  folderName: string | null,
): T | null {
  if (task === null || task.id !== taskId) return task;
  return { ...task, folder_id: folderId, folder_name: folderName };
}

function compareTasks(a: ExplorerTask, b: ExplorerTask): number {
  const tone = STATUS_RANK[taskStatusTone(a.latest_run?.status)] -
    STATUS_RANK[taskStatusTone(b.latest_run?.status)];
  if (tone !== 0) return tone;
  return a.name.localeCompare(b.name);
}

export type RunLogNode = {
  node_id: string;
  label: string;
  operator_type: string | null;
  attempt_id: number | null;
  attempt_number: number | null;
  retry_index: number | null;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  error: string | null;
  log: string;
  log_truncated: boolean;
  log_omitted: boolean;
  log_bytes: number;
  failure_cause: string | null;
};

export type LogViewMode = "all" | "output";

export type RunLogs = {
  run_id: number;
  dag_id: number;
  dag_name: string;
  status: string;
  version: number | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  can_view_technical_logs?: boolean;
  view?: LogViewMode;
  nodes: RunLogNode[];
};

/** Read the aggregated log payload; null when the shape is unusable. */
export function readRunLogs(body: unknown): RunLogs | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.run_id !== "number" || !Array.isArray(record.nodes)) return null;
  const nodes: RunLogNode[] = [];
  for (const item of record.nodes) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (typeof row.node_id !== "string" || typeof row.label !== "string") return null;
    nodes.push({
      node_id: row.node_id,
      label: row.label,
      operator_type: typeof row.operator_type === "string" ? row.operator_type : null,
      attempt_id: typeof row.attempt_id === "number" ? row.attempt_id : null,
      attempt_number: typeof row.attempt_number === "number" ? row.attempt_number : null,
      retry_index: typeof row.retry_index === "number" ? row.retry_index : null,
      status: typeof row.status === "string" ? row.status : "pending",
      started_at: typeof row.started_at === "string" ? row.started_at : null,
      finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
      duration_ms: typeof row.duration_ms === "number" ? row.duration_ms : null,
      error: typeof row.error === "string" ? row.error : null,
      log: typeof row.log === "string" ? row.log : "",
      log_truncated: row.log_truncated === true,
      log_omitted: row.log_omitted === true,
      log_bytes: typeof row.log_bytes === "number" ? row.log_bytes : 0,
      failure_cause: typeof row.failure_cause === "string" ? row.failure_cause : null,
    });
  }
  return {
    run_id: record.run_id,
    dag_id: typeof record.dag_id === "number" ? record.dag_id : 0,
    dag_name: typeof record.dag_name === "string" ? record.dag_name : "",
    status: typeof record.status === "string" ? record.status : "queued",
    version: typeof record.version === "number" ? record.version : null,
    created_at: typeof record.created_at === "string" ? record.created_at : null,
    started_at: typeof record.started_at === "string" ? record.started_at : null,
    finished_at: typeof record.finished_at === "string" ? record.finished_at : null,
    updated_at: typeof record.updated_at === "string" ? record.updated_at : "",
    can_view_technical_logs: record.can_view_technical_logs === true,
    view: record.view === "output" ? "output" : "all",
    nodes,
  };
}

export const RUNNING_STATUSES = new Set(["queued", "running"]);

export function isRunActive(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && RUNNING_STATUSES.has(status);
}

/** Only the nodes the filter names. ``all`` keeps every segment. */
export function filterSegments(nodes: RunLogNode[], nodeId: string): RunLogNode[] {
  if (nodeId === "all") return nodes;
  return nodes.filter((node) => node.node_id === nodeId);
}

/** Plain-text form of the visible segments, for Copy and Download. */
export function segmentsAsText(nodes: RunLogNode[]): string {
  return nodes
    .map((node) => {
      const header = `## ${node.label} [${node.operator_type ?? "node"}] - ${node.status}`;
      return `${header}\n${node.log}`.replace(/\n+$/, "");
    })
    .join("\n\n");
}

export type SegmentSummary = {
  nodes: number;
  failed: number;
  active: number;
  omitted: number;
};

export function summarizeSegments(nodes: RunLogNode[]): SegmentSummary {
  return {
    nodes: nodes.length,
    failed: nodes.filter((node) => node.status === "failed").length,
    active: nodes.filter((node) => isRunActive(node.status)).length,
    omitted: nodes.filter((node) => node.log_omitted).length,
  };
}

/**
 * Keep the collapse state the reader chose. Every node seen for the first
 * time starts expanded; a later poll never reopens a segment the reader
 * collapsed by hand.
 */
export function mergeCollapsedState(
  current: Record<string, boolean>,
  nodes: RunLogNode[],
): Record<string, boolean> {
  let changed = false;
  const next = { ...current };
  for (const node of nodes) {
    if (next[node.node_id] === undefined) {
      next[node.node_id] = false;
      changed = true;
    }
  }
  return changed ? next : current;
}
