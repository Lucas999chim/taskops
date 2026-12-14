/** Health grouping, filtering and ordering for the dashboard task matrix. */

export const TASK_HEALTH_ROW_HEIGHT = 57;
export const TASK_HEALTH_MIN_ROWS = 3;
export const TASK_HEALTH_MAX_ROWS = 12;

/**
 * Fit the task matrix to the viewport instead of leaving a fixed five-row
 * block with dead space on a tall screen. The 460px estimate covers the top
 * bar, page header, range bar, KPI row, card header and pager.
 */
export function taskHealthPageSize(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return TASK_HEALTH_MIN_ROWS;
  }
  const rows = Math.floor((viewportHeight - 460) / TASK_HEALTH_ROW_HEIGHT);
  return Math.min(TASK_HEALTH_MAX_ROWS, Math.max(TASK_HEALTH_MIN_ROWS, rows));
}

export type SystemHealthFooterInput = {
  stale_runs: number;
  stale_after_seconds: number;
  node_stall_after_seconds: number;
};

/**
 * Footer copy for the System health card. Mirrors backend `_stale_runs`:
 * sequential runs go stale without a heartbeat, while node-mode runs go stale
 * with an expired lease, an overdue reschedule wake, or no progress for the
 * node stall window.
 */
export function systemHealthFooter(health: SystemHealthFooterInput): string {
  const { stale_runs, stale_after_seconds, node_stall_after_seconds } = health;
  if (stale_runs > 0) {
    const count = `${stale_runs} stale run${stale_runs === 1 ? "" : "s"}`;
    return `${count}: sequential runs have no heartbeat for ${stale_after_seconds}s; node-mode runs have an expired lease, an overdue reschedule wake, or no progress for ${node_stall_after_seconds}s.`;
  }
  return `No stale runs. Sequential runs go stale after ${stale_after_seconds}s without a heartbeat; node-mode runs go stale with an expired lease, an overdue reschedule wake, or no progress for ${node_stall_after_seconds}s.`;
}

export type TaskHealth = "failed" | "running" | "succeeded" | "never";
export type TaskHealthFilter = "all" | "issues" | "healthy";

export type HealthTask = {
  name: string;
  last_run: { status: string } | null;
};

const HEALTH_RANK: Record<TaskHealth, number> = {
  failed: 0,
  running: 1,
  succeeded: 2,
  never: 3,
};

/** Map the latest run to the four health buckets the dashboard sorts by. */
export function taskHealth(task: HealthTask): TaskHealth {
  const status = task.last_run?.status;
  switch (status) {
    case "failed":
      return "failed";
    case "running":
    case "queued":
      return "running";
    case "success":
      return "succeeded";
    default:
      return "never";
  }
}

export function matchesHealthFilter(
  task: HealthTask,
  filter: TaskHealthFilter,
): boolean {
  if (filter === "all") return true;
  const health = taskHealth(task);
  if (filter === "issues") return health === "failed" || health === "running";
  return health === "succeeded" || health === "never";
}

export function healthCounts(tasks: HealthTask[]): {
  all: number;
  issues: number;
  healthy: number;
} {
  let issues = 0;
  for (const task of tasks) {
    if (matchesHealthFilter(task, "issues")) issues += 1;
  }
  return { all: tasks.length, issues, healthy: tasks.length - issues };
}

/**
 * Failures first, then active runs, successes and tasks that never ran; ties
 * fall back to the task name so polling does not shuffle equal rows.
 */
export function orderHealthTasks<T extends HealthTask>(
  tasks: T[],
  filter: TaskHealthFilter = "all",
): T[] {
  return tasks
    .filter((task) => matchesHealthFilter(task, filter))
    .sort((a, b) => {
      const rank = HEALTH_RANK[taskHealth(a)] - HEALTH_RANK[taskHealth(b)];
      if (rank !== 0) return rank;
      return a.name.localeCompare(b.name);
    });
}
