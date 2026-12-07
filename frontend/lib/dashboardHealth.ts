/** Health grouping, filtering and ordering for the dashboard task matrix. */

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
