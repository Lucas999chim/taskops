import type { DisplayKind, ListKind } from "@/lib/runDisplay";

const OPERATOR_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export type TimeRange = "1h" | "6h" | "24h" | "7d" | "30d" | "custom";
export type TriggerFilter = "scheduled" | "manual";

export type RunFilters = {
  kind: ListKind;
  dagIds: string[];
  statuses: string[];
  triggers: TriggerFilter[];
  range: TimeRange;
  from: string;
  to: string;
};

export type NodeRunFilters = RunFilters & {
  node: string;
  operators: string[];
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
  { label: "Queued", value: "queued" },
  { label: "Running", value: "running" },
  { label: "Succeeded", value: "success" },
  { label: "Failed", value: "failed" },
  { label: "Cancelled", value: "cancelled" },
];

export const NODE_STATUS_OPTIONS = [
  { label: "Queued", value: "queued" },
  { label: "Running", value: "running" },
  { label: "Rescheduled", value: "rescheduled" },
  { label: "Succeeded", value: "success" },
  { label: "Failed", value: "failed" },
  { label: "Cancelled", value: "cancelled" },
  { label: "Skipped", value: "skipped" },
];

export const TRIGGER_OPTIONS: { label: string; value: TriggerFilter }[] = [
  { label: "Scheduled", value: "scheduled" },
  { label: "Manual", value: "manual" },
];

export function defaultRunFilters(kind: ListKind = "formal"): RunFilters {
  return {
    kind,
    dagIds: [],
    statuses: [],
    triggers: [],
    range: DEFAULT_TIME_RANGE,
    from: "",
    to: "",
  };
}

export function defaultNodeRunFilters(): NodeRunFilters {
  return { ...defaultRunFilters(), node: "", operators: [] };
}

/** Read repeated or comma-separated values from a URLSearchParams-like object. */
function multiValues(
  params: { get(key: string): string | null; getAll?(key: string): string[] },
  key: string,
): string[] {
  const raw = typeof params.getAll === "function" ? params.getAll(key) : [params.get(key) ?? ""];
  const values: string[] = [];
  for (const entry of raw) {
    for (const part of String(entry ?? "").split(",")) {
      const item = part.trim();
      if (item && !values.includes(item)) values.push(item);
    }
  }
  return values;
}

export function nodeFiltersFromParams(params: {
  get(key: string): string | null;
  getAll?(key: string): string[];
}): NodeRunFilters {
  const filters: NodeRunFilters = { ...filtersFromParams(params), node: "", operators: [] };
  const node = params.get("node");
  if (node) filters.node = node;
  // A plugin id is only known once the catalog loads, so validate the shared
  // id shape instead of the static built-in list. This keeps deep links such
  // as `/runs?tab=node-runs&operator=example_echo` working.
  filters.operators = multiValues(params, "operator").filter((value) => OPERATOR_ID.test(value));
  const allowedNodeStatuses = new Set(NODE_STATUS_OPTIONS.map((option) => option.value));
  filters.statuses = multiValues(params, "status").filter((value) =>
    allowedNodeStatuses.has(value),
  );
  return filters;
}

export function activeRunFilterCount(filters: RunFilters): number {
  let count = 0;
  if (filters.kind !== "formal") count += 1;
  if (filters.dagIds.length > 0) count += 1;
  if (filters.statuses.length > 0) count += 1;
  if (filters.triggers.length > 0) count += 1;
  if (filters.range !== DEFAULT_TIME_RANGE) count += 1;
  return count;
}

export function activeNodeFilterCount(filters: NodeRunFilters): number {
  let count = activeRunFilterCount(filters);
  if (filters.node.trim()) count += 1;
  if (filters.operators.length > 0) count += 1;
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
  getAll?(key: string): string[];
}): RunFilters {
  const filters = defaultRunFilters();
  const kind = params.get("kind");
  if (kind === "formal" || kind === "debug" || kind === "dry") filters.kind = kind;
  const allowedStatuses = new Set(RUN_STATUS_OPTIONS.map((option) => option.value));
  filters.statuses = multiValues(params, "status").filter((value) => allowedStatuses.has(value));
  filters.dagIds = multiValues(params, "dag_id").filter((value) => /^\d+$/.test(value));
  filters.triggers = multiValues(params, "trigger").filter(
    (value): value is TriggerFilter => value === "scheduled" || value === "manual",
  );
  const range = params.get("range");
  if (
    range === "1h" ||
    range === "6h" ||
    range === "24h" ||
    range === "7d" ||
    range === "30d"
  ) {
    filters.range = range;
  }
  const from = params.get("started_from");
  const to = params.get("started_to");
  if (from || to) {
    // Explicit custom boundaries always win over the preset range parameter.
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
  for (const dagId of filters.dagIds) params.append("dag_id", dagId);
  for (const status of filters.statuses) params.append("status", status);
  for (const trigger of filters.triggers) params.append("trigger", trigger);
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
  if (filters.dagIds.length > 0) body.dag_ids = filters.dagIds.map(Number);
  if (filters.node.trim()) body.node = filters.node.trim();
  if (filters.operators.length > 0) body.operators = filters.operators;
  if (filters.statuses.length > 0) body.statuses = filters.statuses;
  if (filters.triggers.length > 0) body.triggers = filters.triggers;
  const { startedFrom, startedTo } = rangeWindow(filters, now);
  if (startedFrom) body.started_from = startedFrom;
  if (startedTo) body.started_to = startedTo;
  return body;
}

export function buildNodeRunQuery(filters: NodeRunFilters, now: number): string {
  const params = new URLSearchParams();
  params.set("kind", filters.kind);
  for (const dagId of filters.dagIds) params.append("dag_id", dagId);
  if (filters.node.trim()) params.set("node", filters.node.trim());
  for (const operator of filters.operators) params.append("operator", operator);
  for (const status of filters.statuses) params.append("status", status);
  for (const trigger of filters.triggers) params.append("trigger", trigger);
  const { startedFrom, startedTo } = rangeWindow(filters, now);
  if (startedFrom) params.set("started_from", startedFrom);
  if (startedTo) params.set("started_to", startedTo);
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
  marked_success_by: string | null;
  marked_success_at: string | null;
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
    marked_success_by:
      typeof row.marked_success_by === "string" ? row.marked_success_by : null,
    marked_success_at:
      typeof row.marked_success_at === "string" ? row.marked_success_at : null,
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
