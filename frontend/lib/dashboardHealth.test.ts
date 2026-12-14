import { describe, expect, it } from "vitest";

import {
  healthCounts,
  matchesHealthFilter,
  orderHealthTasks,
  systemHealthFooter,
  taskHealth,
  taskHealthPageSize,
  type HealthTask,
} from "./dashboardHealth";

const failed: HealthTask = { name: "beta failed", last_run: { status: "failed" } };
const running: HealthTask = { name: "delta running", last_run: { status: "running" } };
const queued: HealthTask = { name: "echo queued", last_run: { status: "queued" } };
const succeeded: HealthTask = { name: "alpha succeeded", last_run: { status: "success" } };
const never: HealthTask = { name: "gamma never", last_run: null };
const cancelled: HealthTask = { name: "zulu cancelled", last_run: { status: "cancelled" } };
const tasks = [succeeded, never, failed, running, queued, cancelled];

describe("systemHealthFooter", () => {
  const thresholds = { stale_after_seconds: 60, node_stall_after_seconds: 300 };

  it("explains expired leases, overdue reschedule wakes and the 300s stall window for stale runs", () => {
    expect(systemHealthFooter({ ...thresholds, stale_runs: 1 })).toBe(
      "1 stale run: sequential runs have no heartbeat for 60s; node-mode runs have an expired lease, an overdue reschedule wake, or no progress for 300s.",
    );
    expect(systemHealthFooter({ ...thresholds, stale_runs: 3 })).toContain("3 stale runs:");
  });

  it("documents both thresholds and the overdue wake reason when no runs are stale", () => {
    const text = systemHealthFooter({ ...thresholds, stale_runs: 0 });
    expect(text).toBe(
      "No stale runs. Sequential runs go stale after 60s without a heartbeat; node-mode runs go stale with an expired lease, an overdue reschedule wake, or no progress for 300s.",
    );
    expect(text).not.toMatch(/\b\d+ stale runs?:/);
  });

  it("interpolates non-default thresholds instead of hard-coding 60s and 300s", () => {
    const custom = { stale_after_seconds: 90, node_stall_after_seconds: 600 };
    const stale = systemHealthFooter({ ...custom, stale_runs: 2 });
    expect(stale).toBe(
      "2 stale runs: sequential runs have no heartbeat for 90s; node-mode runs have an expired lease, an overdue reschedule wake, or no progress for 600s.",
    );
    expect(stale).not.toContain("60s");
    expect(stale).not.toContain("300s");

    const healthy = systemHealthFooter({ ...custom, stale_runs: 0 });
    expect(healthy).toBe(
      "No stale runs. Sequential runs go stale after 90s without a heartbeat; node-mode runs go stale with an expired lease, an overdue reschedule wake, or no progress for 600s.",
    );
    expect(healthy).not.toContain("60s");
    expect(healthy).not.toContain("300s");
  });
});

describe("taskHealthPageSize", () => {
  it("grows with the viewport and stays inside useful bounds", () => {
    expect(taskHealthPageSize(600)).toBe(3);
    expect(taskHealthPageSize(800)).toBe(5);
    expect(taskHealthPageSize(900)).toBe(7);
    expect(taskHealthPageSize(1080)).toBe(10);
    expect(taskHealthPageSize(4000)).toBe(12);
    expect(taskHealthPageSize(Number.NaN)).toBe(3);
  });
});

describe("taskHealth", () => {
  it("maps run statuses to the four health buckets", () => {
    expect(taskHealth(failed)).toBe("failed");
    expect(taskHealth(running)).toBe("running");
    expect(taskHealth(queued)).toBe("running");
    expect(taskHealth(succeeded)).toBe("succeeded");
    expect(taskHealth(never)).toBe("never");
    expect(taskHealth(cancelled)).toBe("never");
  });
});

describe("orderHealthTasks", () => {
  it("orders failed, running, succeeded and never, then by name", () => {
    expect(orderHealthTasks(tasks).map((task) => task.name)).toEqual([
      "beta failed",
      "delta running",
      "echo queued",
      "alpha succeeded",
      "gamma never",
      "zulu cancelled",
    ]);
  });

  it("sorts equal health buckets by name", () => {
    const rows: HealthTask[] = [
      { name: "bravo", last_run: { status: "failed" } },
      { name: "alpha", last_run: { status: "failed" } },
      { name: "charlie", last_run: null },
      { name: "bravo never", last_run: null },
    ];
    expect(orderHealthTasks(rows).map((task) => task.name)).toEqual([
      "alpha",
      "bravo",
      "bravo never",
      "charlie",
    ]);
  });

  it("keeps only issues or only healthy rows", () => {
    expect(orderHealthTasks(tasks, "issues").map((task) => task.name)).toEqual([
      "beta failed",
      "delta running",
      "echo queued",
    ]);
    expect(orderHealthTasks(tasks, "healthy").map((task) => task.name)).toEqual([
      "alpha succeeded",
      "gamma never",
      "zulu cancelled",
    ]);
  });

  it("does not mutate the source list", () => {
    const source = [...tasks];
    orderHealthTasks(source);
    expect(source).toEqual(tasks);
  });
});

describe("matchesHealthFilter and healthCounts", () => {
  it("counts both sides of the quick filter", () => {
    expect(healthCounts(tasks)).toEqual({ all: 6, issues: 3, healthy: 3 });
  });

  it("treats every task as matching All", () => {
    for (const task of tasks) expect(matchesHealthFilter(task, "all")).toBe(true);
  });
});
