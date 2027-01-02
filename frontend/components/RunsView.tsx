"use client";

import { ListChecks, Play } from "lucide-react";
import { useEffect, useState } from "react";

import { NodeRunsView } from "@/components/NodeRunsView";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import { TaskRunsView } from "@/components/TaskRunsView";
import { apiFetch } from "@/lib/api";
import { getQueryCache, getQueryCacheEpoch, setQueryCache } from "@/lib/queryCache";
import { isGlobalAdmin } from "@/lib/session";
import { TAB_CHANGE_EVENT, useTabQuery } from "@/lib/useTabQuery";
import { cn } from "@/lib/utils";

type TaskOption = { id: number; name: string; permissions: string[] };

const TABS = [
  { value: "task-runs", label: "Task Runs", icon: Play },
  { value: "node-runs", label: "Node Runs", icon: ListChecks },
] as const;

const TAB_KEYS = TABS.map((item) => item.value);

function parseTaskOptions(body: unknown): TaskOption[] {
  if (!Array.isArray(body)) return [];
  const parsed: TaskOption[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id === "number" && typeof row.name === "string") {
      parsed.push({
        id: row.id,
        name: row.name,
        permissions: Array.isArray(row.permissions)
          ? row.permissions.filter((value): value is string => typeof value === "string")
          : [],
      });
    }
  }
  return parsed;
}

export function RunsView() {
  const { me } = useSession();
  const admin = isGlobalAdmin(me);
  const [tab, selectTab] = useTabQuery<(typeof TABS)[number]["value"]>(
    TAB_KEYS,
    "task-runs",
  );
  const [tasks, setTasks] = useState<TaskOption[]>(() =>
    parseTaskOptions(getQueryCache("dags:list")),
  );
  const [tasksLoaded, setTasksLoaded] = useState(
    () => getQueryCache("dags:list") !== undefined,
  );

  useEffect(() => {
    let cancelled = false;
    const epoch = getQueryCacheEpoch();
    void (async () => {
      try {
        const response = await apiFetch("/dags");
        if (!response.ok) return;
        const body: unknown = await response.json().catch(() => null);
        if (cancelled || !Array.isArray(body)) return;
        setQueryCache("dags:list", body, { epoch });
        setTasks(parseTaskOptions(body));
      } catch {
        // The filters still work without the task dropdown.
      } finally {
        if (!cancelled) setTasksLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const nodeRunTasks = tasks.filter((task) =>
    task.permissions.includes("task.view_node_runs"),
  );
  // Global Admins always keep the Node Runs tab, even when the system has no
  // tasks yet. Everyone else only sees it after /dags confirms at least one
  // task grants task.view_node_runs, which avoids a tab flash on load.
  const canViewNodeRuns = admin || nodeRunTasks.length > 0;
  const activeTab = canViewNodeRuns ? tab : "task-runs";

  useEffect(() => {
    if (canViewNodeRuns || !tasksLoaded || tab !== "node-runs") return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", "task-runs");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    window.dispatchEvent(new Event(TAB_CHANGE_EVENT));
  }, [canViewNodeRuns, tasksLoaded, tab]);

  return (
    <>
      <PageHeader title="Runs" />

      {canViewNodeRuns && (
        <div
          role="tablist"
          aria-label="Runs views"
          className="mb-5 inline-flex items-center gap-1 rounded-xl border border-border bg-surface-2/70 p-1"
        >
          {TABS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.value;
            return (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectTab(item.value)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium outline-none transition-[color,background-color,box-shadow] duration-150 ease-[var(--ease-precision)] focus-visible:ring-2 focus-visible:ring-ring/60",
                  active
                    ? "bg-surface text-foreground shadow-sm"
                    : "text-fg-muted hover:text-fg-secondary",
                )}
              >
                <Icon className="size-4" aria-hidden="true" />
                {item.label}
              </button>
            );
          })}
        </div>
      )}

      <div
        key="task-runs-panel"
        hidden={activeTab !== "task-runs"}
        role="tabpanel"
        aria-label="Task Runs"
      >
        <TaskRunsView tasks={tasks} />
      </div>
      {canViewNodeRuns && (
        <div
          key="node-runs-panel"
          hidden={activeTab !== "node-runs"}
          role="tabpanel"
          aria-label="Node Runs"
        >
          <NodeRunsView tasks={nodeRunTasks} hasAnyTasks={tasks.length > 0} />
        </div>
      )}
    </>
  );
}
