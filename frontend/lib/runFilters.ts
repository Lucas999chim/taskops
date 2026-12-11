import type { DisplayKind, ListKind } from "@/lib/runDisplay";

const OPERATOR_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export type TimeRange = "1h" | "6h" | "24h" | "7d" | "30d" | "custom";
export type TriggerFilter = "" | "scheduled" | "manual";

export type RunFilters = {
  kind: ListKind;
  dagId: string;
  status: string;
  trigger: TriggerFilter;
  range: TimeRange;
  from: string;
  to: string;
};

export type NodeRunFilters = RunFilters & {
  node: string;
  operator: string;
};

const RANGE_MS: Record<Exclude<TimeRange, "custom">, number> = {
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

/** Custom windows are capped here in the form and on the backend. */
export const MAX_CUSTOM_RANGE_DAYS = 90;

export const DEFAULT_TIME_RANGE: TimeRange = "24h";

export const TIME_RANGE_OPTIONS: { label: string; value: TimeRange }[] = [
  { label: "1h", value: "1h" },
  { label: "6h", value: "6h" },
  { label: "24h", value: "24h" },
  { label: "7d", value: "7d" },
  { label: "30d", value: "30d" },
  { label: "Custom", value: "custom" },
];

export const RUN_STATUS_OPTIONS = [
  { label: "All statuses", value: "" },
  { label: "Queued", value: "queued" },
  { label: "Running", value: "running" },
  { label: "Succeeded", value: "success" },
  { label: "Failed", value: "failed" },
  { label: "Cancelled", value: "cancelled" },
];

export const NODE_STATUS_OPTIONS = [
  { label: "All statuses", value: "" },
  { label: "Queued", value: "queued" },
  { label: "Running", value: "running" },
  { label: "Rescheduled", value: "rescheduled" },
  { label: "Succeeded", value: "success" },
  { label: "Failed", value: "failed" },
  { label: "Cancelled", value: "cancelled" },
];

export const OPERATOR_OPTIONS = [
  { label: "All operators", value: "" },
  { label: "Start", value: "start" },
  { label: "Branch", value: "branch" },
  { label: "Empty", value: "empty" },
  { label: "Bash", value: "bash" },
  { label: "Python", value: "python" },
  { label: "Python Branch", value: "python_branch" },
  { label: "Python sensor", value: "python_sensor" },
  { label: "SQL execute", value: "sql_execute" },
  { label: "SQL check", value: "sql_check" },
  { label: "SQL branch", value: "sql_branch" },
  { label: "SQL export", value: "sql_export" },
  { label: "HTTP", value: "http" },
  { label: "SSH", value: "ssh" },
  { label: "SFTP", value: "sftp" },
  { label: "SFTP sensor", value: "sftp_sensor" },
  { label: "SQL sensor", value: "sql_sensor" },
  { label: "External task sensor", value: "external_task_sensor" },
  { label: "Send email", value: "send_email" },
  { label: "Wait", value: "timedelta" },
];

export function defaultRunFilters(kind: ListKind = "formal"): RunFilters {
  return { kind, dagId: "", status: "", trigger: "", range: DEFAULT_TIME_RANGE, from: "", to: "" };
}

export function defaultNodeRunFilters(): NodeRunFilters {
  return { ...defaultRunFilters(), node: "", operator: "" };
}

export function nodeFiltersFromParams(params: {
  get(key: string): string | null;
}): NodeRunFilters {
  const filters: NodeRunFilters = { ...filtersFromParams(params), node: "", operator: "" };
  const node = params.get("node");
  if (node) filters.node = node;
  const operator = params.get("operator");
  // A plugin id is only known once the catalog loads, so validate the shared
  // id shape instead of the static built-in list. This keeps deep links such
  // as `/runs?tab=node-runs&operator=example_echo` working.
  if (operator && OPERATOR_ID.test(operator)) {
    filters.operator = operator;
  }
  return filters;
}

export function activeRunFilterCount(filters: RunFilters): number {
  let count = 0;
  if (filters.kind !== "formal") count += 1;
  if (filters.dagId) count += 1;
  if (filters.status) count += 1;
  if (filters.trigger) count += 1;
  if (filters.range !== DEFAULT_TIME_RANGE) count += 1;
  return count;
}

export function activeNodeFilterCount(filters: NodeRunFilters): number {
  let count = activeRunFilterCount(filters);
  if (filters.node.trim()) count += 1;
  if (filters.operator) count += 1;
  return count;
}

export function rangeWindow(
  filters: Pick<RunFilters, "range" | "from" | "to">,
  now: number,
): { startedFrom: string | null; startedTo: string | null } {
  if (filters.range === "custom") {
    return {
      startedFrom: localInputToIso(filters.from),
      startedTo: localInputToIso(filters.to),
    };
  }
  return {
    startedFrom: new Date(now - RANGE_MS[filters.range]).toISOString(),
    startedTo: null,
  };
}

/**
 * Convert an ISO instant to the ``datetime-local`` value the browser expects.
 *
 * The input has minute precision. The start of a window is rounded down and
 * the end is rounded up, so a link such as ``started_to=10:10:34`` still
 * includes the run that started at 10:10:20 after the round trip.
 */
export function isoToLocalInput(
  value: string | null | undefined,
  edge: "start" | "end" = "start",
): string {
  if (!value) return "";
  // Backend timestamps are naive UTC; a browser-parsed string without a zone
  // would be read as local time and shift the window.
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  const parsed = new Date(hasZone ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime())) return "";
  if (edge === "end" && (parsed.getSeconds() > 0 || parsed.getMilliseconds() > 0)) {
    parsed.setMinutes(parsed.getMinutes() + 1);
  }
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(
    parsed.getHours(),
  )}:${pad(parsed.getMinutes())}`;
}

/**
 * Seed the task runs filters from the URL, so a dashboard link such as
 * ``/runs?status=failed&started_from=...`` opens already filtered.
 */
export function filtersFromParams(params: {
  get(key: string): string | null;
}): RunFilters {
  const filters = defaultRunFilters();
  const kind = params.get("kind");
  if (kind === "formal" || kind === "debug" || kind === "dry") filters.kind = kind;
  const status = params.get("status");
  if (status && RUN_STATUS_OPTIONS.some((option) => option.value === status)) {
    filters.status = status;
  }
  const dagId = params.get("dag_id");
  if (dagId && /^\d+$/.test(dagId)) filters.dagId = dagId;
  const trigger = params.get("trigger");
  if (trigger === "scheduled" || trigger === "manual") filters.trigger = trigger;
  const from = params.get("started_from");
  const to = params.get("started_to");
  if (from || to) {
    filters.range = "custom";
    filters.from = isoToLocalInput(from, "start");
    filters.to = isoToLocalInput(to, "end");
  }
  return filters;
}

export function localInputToIso(value: string): string | null {
  if (!value.trim()) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * Inline validation for the Custom window. A preset is always valid; Custom
 * needs both ends and at most 90 days, matching the backend guard.
 */
export function runRangeError(
  filters: Pick<RunFilters, "range" | "from" | "to">,
): string | null {
  if (filters.range !== "custom") return null;
  if (!filters.from.trim() || !filters.to.trim()) {
    return "Choose both a start and an end for the custom range";
  }
  const from = localInputToIso(filters.from);
  const to = localInputToIso(filters.to);
  if (from === null || to === null) return "Enter valid start and end times";
  const span = Date.parse(to) - Date.parse(from);
  if (span < 0) return "The end cannot be before the start";
  if (span > MAX_CUSTOM_RANGE_DAYS * 24 * 60 * 60 * 1000) {
    return `Custom ranges are limited to ${MAX_CUSTOM_RANGE_DAYS} days`;
  }
  return null;
}

export function buildRunQuery(filters: RunFilters, now: number): string {
  const params = new URLSearchParams();
  params.set("kind", filters.kind);
  if (filters.dagId) params.set("dag_id", filters.dagId);
  if (filters.status) params.set("status", filters.status);
  if (filters.trigger) params.set("trigger", filters.trigger);
  const { startedFrom, startedTo } = rangeWindow(filters, now);
  if (startedFrom) params.set("started_from", startedFrom);
  if (startedTo) params.set("started_to", startedTo);
  return params.toString();
}

export function nodeFilterBody(
  filters: NodeRunFilters,
  now: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = { kind: filters.kind };
  if (filters.dagId) body.dag_id = Number(filters.dagId);
  if (filters.node.trim()) body.node = filters.node.trim();
  if (filters.operator) body.operator = filters.operator;
  if (filters.status) body.status = filters.status;
  if (filters.trigger) body.trigger = filters.trigger;
  const { startedFrom, startedTo } = rangeWindow(filters, now);
  if (startedFrom) body.started_from = startedFrom;
  if (startedTo) body.started_to = startedTo;
  return body;
}

export function buildNodeRunQuery(filters: NodeRunFilters, now: number): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(nodeFilterBody(filters, now))) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  return params.toString();
}

export type NodeRunRow = {
  run_id: number;
  dag_id: number;
  dag_name: string;
  run_status: string;
  run_kind: DisplayKind;
  version: number;
  scheduled: boolean;
  triggered_by: string | null;
  node_id: string;
  node_label: string;
  operator: string | null;
  attempt_id: number;
  attempt_no: number;
  retry_index: number;
  status: string;
  reschedule_at: string | null;
  reschedule_summary: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  error_summary: string | null;
};

export function readNodeRun(item: unknown): NodeRunRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.run_id !== "number" ||
    typeof row.dag_id !== "number" ||
    typeof row.dag_name !== "string" ||
    typeof row.run_status !== "string" ||
    typeof row.node_id !== "string" ||
    typeof row.attempt_id !== "number" ||
    typeof row.attempt_no !== "number" ||
    typeof row.status !== "string"
  ) {
    return null;
  }
  return {
    run_id: row.run_id,
    dag_id: row.dag_id,
    dag_name: row.dag_name,
    run_status: row.run_status,
    run_kind: readRunKind(row.run_kind),
    version: typeof row.version === "number" ? row.version : 0,
    scheduled: row.scheduled === true,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    node_id: row.node_id,
    node_label: typeof row.node_label === "string" ? row.node_label : row.node_id,
    operator: typeof row.operator === "string" ? row.operator : null,
    attempt_id: row.attempt_id,
    attempt_no: row.attempt_no,
    retry_index: typeof row.retry_index === "number" ? row.retry_index : 0,
    status: row.status,
    reschedule_at: typeof row.reschedule_at === "string" ? row.reschedule_at : null,
    reschedule_summary:
      typeof row.reschedule_summary === "string" ? row.reschedule_summary : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
    duration_ms: typeof row.duration_ms === "number" ? row.duration_ms : null,
    error_summary: typeof row.error_summary === "string" ? row.error_summary : null,
  };
}

function readRunKind(value: unknown): DisplayKind {
  switch (value) {
    case "formal":
    case "debug":
    case "try":
    case "dry":
      return value;
    default:
      return "formal";
  }
}

export function targetKey(target: { run_id: number; node_id: string }): string {
  return `${target.run_id}:${target.node_id}`;
}
