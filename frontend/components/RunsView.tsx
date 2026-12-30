"use client";

import { ListChecks, Play } from "lucide-react";
import { useEffect, useState } from "react";

import { NodeRunsView } from "@/components/NodeRunsView";
import { PageHeader } from "@/components/PageHeader";
import { TaskRunsView } from "@/components/TaskRunsView";
import { apiFetch } from "@/lib/api";
import { getQueryCache, getQueryCacheEpoch, setQueryCache } from "@/lib/queryCache";
import { useTabQuery } from "@/lib/useTabQuery";
import { cn } from "@/lib/utils";

type TaskOption = { id: number; name: string; permissions: string[] };

const TABS = [
  { value: "task-runs", label: "Task Runs", icon: Play },
  { value: "node-runs", label: "Node Runs", icon: ListChecks },
] as const;

const TAB_KEYS = TABS.map((item) => item.value);

export function RunsView() {
  const [tab, selectTab] = useTabQuery<(typeof TABS)[number]["value"]>(
    TAB_KEYS,
    "task-runs",
  );
  const [tasks, setTasks] = useState<TaskOption[]>(() => {
    const cached = getQueryCache<
      { id: number; name: string; permissions?: unknown }[]
    >("dags:list");
    return cached
      ? cached.map((row) => ({
          id: row.id,
          name: row.name,
          permissions: Array.isArray(row.permissions)
            ? row.permissions.filter((value): value is string => typeof value === "string")
            : [],
        }))
      : [];
  });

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
        setTasks(parsed);
      } catch {
        // The filters still work without the task dropdown.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const dagTasks = tasks.filter((task) => task.permissions.includes("task.view_dag"));

  return (
    <>
      <PageHeader title="Runs" />

      <div
        role="tablist"
        aria-label="Runs views"
        className="mb-5 inline-flex items-center gap-1 rounded-xl border border-border bg-surface-2/70 p-1"
      >
        {TABS.map((item) => {
          const Icon = item.icon;
          const active = tab === item.value;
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

      <div hidden={tab !== "task-runs"} role="tabpanel" aria-label="Task Runs">
        <TaskRunsView tasks={tasks} />
      </div>
      <div hidden={tab !== "node-runs"} role="tabpanel" aria-label="Node Runs">
        <NodeRunsView tasks={dagTasks} hasAnyTasks={tasks.length > 0} />
      </div>
    </>
  );
}
