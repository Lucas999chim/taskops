// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RunsView } from "@/components/RunsView";
import { apiFetch } from "@/lib/api";
import { clearQueryCache } from "@/lib/queryCache";
import type { SessionUser } from "@/lib/session";

const lifecycle = vi.hoisted(() => ({ taskRunsMounts: 0, taskRunsUnmounts: 0 }));

vi.mock("@/components/TaskRunsView", () => ({
  TaskRunsView: ({ tasks }: { tasks: { id: number }[] }) => {
    useEffect(() => {
      lifecycle.taskRunsMounts += 1;
      return () => {
        lifecycle.taskRunsUnmounts += 1;
      };
    }, []);
    return <div data-testid="task-runs-view">{tasks.map((task) => task.id).join(",")}</div>;
  },
}));

vi.mock("@/components/NodeRunsView", () => ({
  NodeRunsView: ({
    tasks,
    hasAnyTasks,
  }: {
    tasks: { id: number }[];
    hasAnyTasks?: boolean;
  }) => (
    <div data-testid="node-runs-view" data-has-any={String(hasAnyTasks)}>
      {tasks.map((task) => task.id).join(",")}
    </div>
  ),
}));

vi.mock("@/components/PageHeader", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

const session = vi.hoisted(() => ({ me: null as SessionUser | null }));

vi.mock("@/components/SessionGate", () => ({
  useSession: () => ({ me: session.me, ready: true, refresh: async () => {} }),
}));

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function render() {
  act(() => {
    root = createRoot(container!);
    root.render(<RunsView />);
  });
}

function tabs(): string[] {
  return Array.from(container?.querySelectorAll('[role="tab"]') ?? []).map(
    (node) => node.textContent?.trim() ?? "",
  );
}

function tablist(): Element | null {
  return container?.querySelector('[role="tablist"]') ?? null;
}

const viewerSession: SessionUser = {
  username: "viewer",
  role: "user",
  auth_source: "local_user",
  is_global_admin: false,
};

const adminSession: SessionUser = {
  username: "admin",
  role: "admin",
  auth_source: "local",
  is_global_admin: true,
};

describe("RunsView Node Runs tab visibility", () => {
  beforeEach(() => {
    clearQueryCache();
    lifecycle.taskRunsMounts = 0;
    lifecycle.taskRunsUnmounts = 0;
    session.me = viewerSession;
    apiFetchMock.mockReset();
    window.history.replaceState(null, "", "/runs");
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    clearQueryCache();
    vi.restoreAllMocks();
  });

  it("hides the tab strip and Node Runs view for a user without task.view_node_runs", async () => {
    apiFetchMock.mockResolvedValue(
      jsonResponse([
        { id: 1, name: "Task A", permissions: ["task.view", "task.view_dag"] },
        { id: 2, name: "Task B", permissions: ["task.view"] },
      ]),
    );
    render();
    // Never flashes the Node Runs tab while /dags is still loading.
    expect(tablist()).toBeNull();
    expect(tabs()).toEqual([]);
    expect(container?.textContent).not.toContain("Node Runs");
    await flush();

    expect(tablist()).toBeNull();
    expect(tabs()).toEqual([]);
    expect(container?.querySelector('[data-testid="node-runs-view"]')).toBeNull();
    expect(
      container?.querySelector('[data-testid="task-runs-view"]')?.textContent,
    ).toBe("1,2");
  });

  it("falls back to Task Runs and rewrites the URL when ?tab=node-runs is not permitted", async () => {
    window.history.replaceState(
      null,
      "",
      "/runs?tab=node-runs&dag_id=7&status=skipped&status=rescheduled",
    );
    let resolveFetch: ((value: Response) => void) | null = null;
    apiFetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    render();
    await flush(2);
    // The fallback waits for /dags before rewriting the URL.
    expect(window.location.search).toContain("tab=node-runs");
    expect(tablist()).toBeNull();

    act(() => {
      resolveFetch?.(
        jsonResponse([
          { id: 7, name: "Task A", permissions: ["task.view", "task.view_dag"] },
        ]),
      );
    });
    await flush();

    expect(tablist()).toBeNull();
    expect(container?.querySelector('[data-testid="node-runs-view"]')).toBeNull();
    const params = new URLSearchParams(window.location.search);
    expect(params.get("tab")).toBe("task-runs");
    expect(params.get("dag_id")).toBe("7");
    expect(params.getAll("status")).toEqual(["skipped", "rescheduled"]);
    expect(
      container?.querySelector('[data-testid="task-runs-view"]')?.textContent,
    ).toBe("7");
  });

  it("shows both tabs once /dags confirms one task grants task.view_node_runs without remounting TaskRunsView", async () => {
    let resolveFetch: ((value: Response) => void) | null = null;
    apiFetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    render();
    // A permitted non-admin still starts hidden until /dags confirms access.
    expect(tablist()).toBeNull();
    expect(lifecycle.taskRunsMounts).toBe(1);
    expect(lifecycle.taskRunsUnmounts).toBe(0);
    act(() => {
      resolveFetch?.(
        jsonResponse([
          { id: 1, name: "Task A", permissions: ["task.view", "task.view_node_runs"] },
          { id: 2, name: "Task B", permissions: ["task.view", "task.view_dag"] },
        ]),
      );
    });
    await flush();

    expect(tabs()).toEqual(["Task Runs", "Node Runs"]);
    expect(lifecycle.taskRunsMounts).toBe(1);
    expect(lifecycle.taskRunsUnmounts).toBe(0);
    expect(
      container?.querySelector('[data-testid="node-runs-view"]')?.textContent,
    ).toBe("1");
    expect(
      container?.querySelector('[data-testid="task-runs-view"]')?.textContent,
    ).toBe("1,2");
  });

  it("keeps both tabs for a Global Admin even when the system has zero tasks", async () => {
    session.me = adminSession;
    let resolveFetch: ((value: Response) => void) | null = null;
    apiFetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    render();
    expect(tablist()).not.toBeNull();
    expect(tabs()).toEqual(["Task Runs", "Node Runs"]);

    act(() => {
      resolveFetch?.(jsonResponse([]));
    });
    await flush();
    expect(tablist()).not.toBeNull();
    expect(tabs()).toEqual(["Task Runs", "Node Runs"]);
    expect(
      container?.querySelector('[data-testid="node-runs-view"]')?.getAttribute(
        "data-has-any",
      ),
    ).toBe("false");
  });
});
