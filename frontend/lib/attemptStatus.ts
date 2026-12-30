import { isOperator, operatorLabel, START_OPERATOR } from "@/lib/dagDefinition";

export type AttemptStatus =
  | "queued"
  | "running"
  | "rescheduled"
  | "success"
  | "failed"
  | "cancelled"
  | "skipped";

export type CanvasTone = AttemptStatus | "checking" | "checked" | "check-failed";

export type AttemptContext = {
  nodeId: string;
  attemptId: number | null;
};

export type ConnectionWaitRef = {
  kind: "data_source" | "host";
  connection: string;
  in_use: number;
  limit: number;
  message: string;
};

export type AttemptRef = {
  id: number;
  node_id: string | null;
  attempt_number: number;
  status: string;
  read_only: boolean;
  started_at?: string | null;
  finished_at?: string | null;
  connection_wait?: ConnectionWaitRef | null;
  // Node-level fields (ADR §8.1). Older payloads may omit them.
  node_class?: "control" | "executable";
  retry_index?: number;
  ready?: boolean;
  selected_edge?: string | null;
  failure_cause?: string | null;
  lease_expires_at?: string | null;
  first_started_at?: string | null;
  reschedule_at?: string | null;
  reschedule_summary?: string | null;
  sensor_state?: Record<string, unknown> | null;
  marked_success_by?: string | null;
  marked_success_at?: string | null;
};

/** Child run id stored by trigger_task in the attempt's sensor_state. */
export function triggerChildRunId(attempt: { sensor_state?: unknown } | null): number | null {
  const state = attempt?.sensor_state;
  if (!state || typeof state !== "object") return null;
  const raw = (state as { child_run_id?: unknown }).child_run_id;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) return Number(raw);
  return null;
}

export const CONNECTION_WAIT_TAG = "Waiting for connection";

export function connectionWaitTag(attempt: AttemptRef | null): typeof CONNECTION_WAIT_TAG | null {
  return attempt?.connection_wait ? CONNECTION_WAIT_TAG : null;
}

export function readConnectionWait(value: unknown): ConnectionWaitRef | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.kind !== "data_source" && row.kind !== "host") return null;
  if (typeof row.connection !== "string" || typeof row.message !== "string") return null;
  if (typeof row.in_use !== "number" || typeof row.limit !== "number") return null;
  return {
    kind: row.kind,
    connection: row.connection,
    in_use: row.in_use,
    limit: row.limit,
    message: row.message,
  };
}

export type SnapshotBorder = { color: string; dashed: boolean };

type BorderKind =
  | "pending"
  | "running"
  | "rescheduled"
  | "success"
  | "failed"
  | "cancelled"
  | "skipped"
  | "none";

/** Run-detail node border. Queued uses the pending color. No attempt is dashed. */
export function snapshotNodeBorder(status: string | null): SnapshotBorder {
  const kind = borderKind(status);
  switch (kind) {
    case "pending":
      return { color: "#94a3b8", dashed: false };
    case "running":
      return { color: "#3b82f6", dashed: false };
    case "rescheduled":
      return { color: "#8b5cf6", dashed: true };
    case "success":
      return { color: "#22c55e", dashed: false };
    case "failed":
      return { color: "#ef4444", dashed: false };
    case "cancelled":
      return { color: "#f59e0b", dashed: false };
    case "skipped":
      return { color: "#64748b", dashed: false };
    case "none":
      return { color: "#cbd5e1", dashed: true };
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function snapshotNodeLabel(operator: string, displayName: string | undefined): string {
  const trimmed = displayName?.trim() ?? "";
  if (trimmed) return trimmed;
  if (operator === START_OPERATOR || isOperator(operator)) return operatorLabel(operator);
  if (operator) return operator;
  return "Operator";
}

function borderKind(status: string | null): BorderKind {
  switch (status) {
    case "pending":
    case "queued":
      return "pending";
    case "running":
    case "rescheduled":
    case "success":
    case "failed":
    case "cancelled":
    case "skipped":
      return status;
    default:
      return "none";
  }
}

export function attemptIdForNode(attempts: AttemptRef[], nodeId: string): number | null {
  return currentAttempt(attempts, nodeId)?.id ?? null;
}

export function attemptForNode(attempts: AttemptRef[], nodeId: string): AttemptRef | null {
  return currentAttempt(attempts, nodeId);
}

/** Status painted for one node. Pending work is queued only while the run is still active. */
export function nodeAttemptStatus(
  attempts: AttemptRef[],
  nodeId: string,
  runStatus: string,
): AttemptStatus | null {
  const attempt = currentAttempt(attempts, nodeId);
  if (attempt) return asAttemptStatus(attempt.status);
  if (runStatus === "queued" || runStatus === "running") return "queued";
  return null;
}

export function attemptStatusColor(status: AttemptStatus): string {
  switch (status) {
    case "queued":
      return "#D1D5DB";
    case "running":
      return "#2563EB";
    case "rescheduled":
      return "#7C3AED";
    case "success":
      return "#16A34A";
    case "failed":
      return "#DC2626";
    case "cancelled":
      return "#D97706";
    case "skipped":
      return "#64748B";
    default: {
      const unexpected: never = status;
      return unexpected;
    }
  }
}

/**
 * Dry-run success means the node was checked, not executed.
 * That tone is not the success green used for a real run.
 */
export function canvasTone(status: AttemptStatus, dryRun: boolean): CanvasTone {
  if (!dryRun) return status;
  switch (status) {
    case "success":
      return "checked";
    case "failed":
      return "check-failed";
    case "running":
      return "checking";
    case "queued":
    case "rescheduled":
    case "cancelled":
    case "skipped":
      return status;
    default: {
      const unexpected: never = status;
      return unexpected;
    }
  }
}

export function canvasToneLabel(tone: CanvasTone): string {
  switch (tone) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "rescheduled":
      return "Rescheduled";
    case "checking":
      return "Checking";
    case "success":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Skipped";
    case "checked":
      return "Not executed";
    case "check-failed":
      return "Check failed";
    default: {
      const unexpected: never = tone;
      return unexpected;
    }
  }
}

function currentAttempt(attempts: AttemptRef[], nodeId: string): AttemptRef | null {
  let chosen: AttemptRef | null = null;
  for (const attempt of attempts) {
    if (attempt.node_id !== nodeId) continue;
    if (chosen === null || preferAttempt(attempt, chosen)) chosen = attempt;
  }
  return chosen;
}

function preferAttempt(candidate: AttemptRef, current: AttemptRef): boolean {
  if (!candidate.read_only && current.read_only) return true;
  if (candidate.read_only && !current.read_only) return false;
  if (candidate.attempt_number !== current.attempt_number) {
    return candidate.attempt_number > current.attempt_number;
  }
  // A node retry keeps the Clear generation and increments retry_index, so
  // the newest retry row must win over the failed original.
  return (candidate.retry_index ?? 0) >= (current.retry_index ?? 0);
}

export function isControlAttempt(attempt: AttemptRef | null): boolean {
  return attempt?.node_class === "control";
}

/** Human label for a failure cause; no new attempt status is introduced. */
export function failureCauseLabel(cause: string | null | undefined): string | null {
  switch (cause) {
    case "timeout":
      return "Timed out";
    case "cancelled":
      return "Cancelled";
    default:
      return null;
  }
}

export function retryLabel(retryIndex: number | null | undefined): string | null {
  const value = retryIndex ?? 0;
  return value > 0 ? `retry ${value}` : null;
}

function asAttemptStatus(status: string): AttemptStatus | null {
  if (isAttemptStatus(status)) return status;
  return null;
}

function isAttemptStatus(status: string): status is AttemptStatus {
  switch (status) {
    case "queued":
    case "running":
    case "rescheduled":
    case "success":
    case "failed":
    case "cancelled":
    case "skipped":
      return true;
    default:
      return false;
  }
}
