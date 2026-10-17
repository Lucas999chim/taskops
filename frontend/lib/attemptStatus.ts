export type AttemptStatus = "queued" | "running" | "success" | "failed" | "cancelled";

export type CanvasTone = AttemptStatus | "checking" | "checked" | "check-failed";

export type AttemptRef = {
  id: number;
  node_id: string | null;
  attempt_number: number;
  status: string;
  read_only: boolean;
};

export function attemptIdForNode(attempts: AttemptRef[], nodeId: string): number | null {
  return currentAttempt(attempts, nodeId)?.id ?? null;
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
    case "success":
      return "#16A34A";
    case "failed":
      return "#DC2626";
    case "cancelled":
      return "#D97706";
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
    case "cancelled":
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
    case "checking":
      return "Checking";
    case "success":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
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
  return candidate.attempt_number >= current.attempt_number;
}

function asAttemptStatus(status: string): AttemptStatus | null {
  if (isAttemptStatus(status)) return status;
  return null;
}

function isAttemptStatus(status: string): status is AttemptStatus {
  switch (status) {
    case "queued":
    case "running":
    case "success":
    case "failed":
    case "cancelled":
      return true;
    default:
      return false;
  }
}
