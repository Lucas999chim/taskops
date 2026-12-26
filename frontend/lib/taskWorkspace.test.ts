import { describe, expect, it } from "vitest";

import {
  buildExplorerTree,
  filterSegments,
  isRunActive,
  mergeCollapsedState,
  oneTaskWithFolder,
  readRunLogs,
  segmentsAsText,
  summarizeSegments,
  taskEnabledPatch,
  taskStatusTone,
  withTaskFolder,
  type ExplorerTask,
  type RunLogNode,
} from "@/lib/taskWorkspace";

const folders = [
  { id: 2, name: "Ops", can_create_task: true },
  { id: 1, name: "Finance" },
];

const tasks: ExplorerTask[] = [
  {
    id: 10,
    name: "Daily report",
    folder_id: 1,
    latest_run: { id: 5, status: "failed", created_at: null },
  },
  {
    id: 11,
    name: "Hourly sync",
    folder_id: 2,
    latest_run: { id: 6, status: "running", created_at: null },
  },
  { id: 12, name: "Loose task", folder_id: null },
];

describe("buildExplorerTree", () => {
  it("groups by folder name and keeps Unassigned separate", () => {
    const tree = buildExplorerTree(tasks, folders, "");
    expect(tree.map((group) => group.name)).toEqual([
      "Finance",
      "Ops",
      "Unassigned",
    ]);
    expect(tree[0].tasks.map((task) => task.name)).toEqual(["Daily report"]);
    expect(tree[1].canCreateTask).toBe(true);
    expect(tree[2].tasks.map((task) => task.name)).toEqual(["Loose task"]);
  });

  it("filters by task name or id and hides empty folders", () => {
    const byName = buildExplorerTree(tasks, folders, "hourly");
    expect(byName.map((group) => group.name)).toEqual(["Ops"]);

    const byId = buildExplorerTree(tasks, folders, "10");
    expect(byId.map((group) => group.name)).toEqual(["Finance"]);

    const none = buildExplorerTree(tasks, folders, "nothing-here");
    expect(none).toEqual([]);
  });

  it("keeps every task in a folder whose own name matches", () => {
    const tree = buildExplorerTree(tasks, folders, "finance");
    expect(tree).toHaveLength(1);
    expect(tree[0].tasks).toHaveLength(1);
  });

  it("sorts the latest run status before the name", () => {
    const tree = buildExplorerTree(
      [
        { id: 1, name: "alpha", folder_id: 1, latest_run: { id: 1, status: "success", created_at: null } },
        { id: 2, name: "beta", folder_id: 1, latest_run: { id: 2, status: "failed", created_at: null } },
        { id: 3, name: "gamma", folder_id: 1, latest_run: { id: 3, status: "running", created_at: null } },
      ],
      folders,
      "",
    );
    expect(tree[0].tasks.map((task) => task.name)).toEqual([
      "gamma",
      "beta",
      "alpha",
    ]);
  });
});

describe("folder move helpers", () => {
  it("updates the moved task's folder id and badge name in one pass", () => {
    const moved = withTaskFolder(tasks, 10, 2, "Ops");
    expect(moved.find((task) => task.id === 10)).toMatchObject({
      folder_id: 2,
      folder_name: "Ops",
    });
    expect(moved.find((task) => task.id === 11)).toBe(tasks[1]);
  });

  it("updates the selected task header without touching another task", () => {
    const detail = { id: 10, folder_id: 1, folder_name: "Finance", extra: "keep" };
    expect(oneTaskWithFolder(detail, 10, null, null)).toEqual({
      id: 10,
      folder_id: null,
      folder_name: null,
      extra: "keep",
    });
    expect(oneTaskWithFolder(detail, 11, null, null)).toBe(detail);
    expect(oneTaskWithFolder(null, 10, null, null)).toBeNull();
  });
});

describe("taskEnabledPatch", () => {
  it("sends only is_enabled so stale concurrency never overwrites another editor", () => {
    expect(taskEnabledPatch(false)).toEqual({ is_enabled: false });
    expect(Object.keys(taskEnabledPatch(true))).toEqual(["is_enabled"]);
    expect(taskEnabledPatch(true)).toEqual({ is_enabled: true });
  });
});

describe("status tone", () => {
  it("maps run statuses to the four dot colours", () => {
    expect(taskStatusTone("success")).toBe("success");
    expect(taskStatusTone("failed")).toBe("failed");
    expect(taskStatusTone("running")).toBe("running");
    expect(taskStatusTone("queued")).toBe("queued");
    expect(taskStatusTone("cancelled")).toBe("queued");
    expect(taskStatusTone(null)).toBe("queued");
  });
});

const body = {
  run_id: 9,
  dag_id: 3,
  dag_name: "nightly",
  status: "failed",
  version: 2,
  created_at: null,
  started_at: null,
  finished_at: null,
  updated_at: "2026-01-01T00:00:00+00:00",
  nodes: [
    {
      node_id: "extract",
      label: "Extract",
      operator_type: "bash",
      attempt_id: 21,
      attempt_number: 1,
      retry_index: 0,
      status: "success",
      started_at: "2026-01-01T00:00:01.000Z",
      finished_at: "2026-01-01T00:00:02.000Z",
      duration_ms: 1000,
      error: null,
      log: "[2026-01-01T00:00:01.000Z] INFO - ok\n",
      log_truncated: false,
      log_omitted: false,
      log_bytes: 42,
      failure_cause: null,
    },
    {
      node_id: "load",
      label: "Load",
      operator_type: "python",
      attempt_id: 22,
      attempt_number: 1,
      retry_index: 0,
      status: "failed",
      started_at: "2026-01-01T00:00:03.000Z",
      finished_at: "2026-01-01T00:00:04.000Z",
      duration_ms: 1000,
      error: "boom",
      log: "boom\n",
      log_truncated: false,
      log_omitted: false,
      log_bytes: 5,
      failure_cause: "operator_failed",
    },
  ],
};

describe("readRunLogs", () => {
  it("reads each node segment", () => {
    const logs = readRunLogs(body);
    expect(logs?.nodes).toHaveLength(2);
    expect(logs?.nodes[1].error).toBe("boom");
    expect(logs?.status).toBe("failed");
  });

  it("rejects a payload without nodes", () => {
    expect(readRunLogs({ run_id: 1 })).toBeNull();
    expect(readRunLogs(null)).toBeNull();
  });
});

describe("segment helpers", () => {
  const nodes = readRunLogs(body)!.nodes;

  it("filters to one node and keeps order", () => {
    expect(filterSegments(nodes, "all")).toHaveLength(2);
    expect(filterSegments(nodes, "load").map((node) => node.label)).toEqual(["Load"]);
  });

  it("formats the visible segments as text", () => {
    const text = segmentsAsText(nodes);
    expect(text).toContain("## Extract [bash] - success");
    expect(text).toContain("## Load [python] - failed");
    expect(text).toContain("boom");
  });

  it("summarizes failures and active segments", () => {
    expect(summarizeSegments(nodes)).toEqual({
      nodes: 2,
      failed: 1,
      active: 0,
      omitted: 0,
    });
    expect(isRunActive("queued")).toBe(true);
    expect(isRunActive("failed")).toBe(false);
  });

  it("counts segments whose log was omitted by the total budget", () => {
    expect(
      summarizeSegments([
        nodes[0],
        { ...nodes[1], log: "", log_omitted: true },
      ]).omitted,
    ).toBe(1);
  });
});

describe("mergeCollapsedState", () => {
  const node = (nodeId: string, status: string): RunLogNode => ({
    node_id: nodeId,
    label: nodeId,
    operator_type: "bash",
    attempt_id: 1,
    attempt_number: 1,
    retry_index: 0,
    status,
    started_at: null,
    finished_at: null,
    duration_ms: null,
    error: null,
    log: "",
    log_truncated: false,
    log_omitted: false,
    log_bytes: 0,
    failure_cause: null,
  });

  it("opens every newly seen node expanded regardless of status", () => {
    const next = mergeCollapsedState({}, [node("a", "success"), node("b", "failed"), node("c", "running")]);
    expect(next).toEqual({ a: false, b: false, c: false });
  });

  it("keeps a failure the reader collapsed by hand", () => {
    const current = { b: true };
    expect(mergeCollapsedState(current, [node("b", "failed")])).toBe(current);
  });

  it("keeps manual collapse of a successful node across polls", () => {
    const current = { a: true };
    expect(mergeCollapsedState(current, [node("a", "success")])).toBe(current);
  });

  it("initializes a segment that appears in a later poll as expanded", () => {
    expect(mergeCollapsedState({ a: true }, [node("a", "success"), node("b", "failed")])).toEqual({
      a: true,
      b: false,
    });
  });
});
