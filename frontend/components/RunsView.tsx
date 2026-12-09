"use client";

import { ListChecks, Play } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

import { NodeRunsView } from "@/components/NodeRunsView";
import { PageHeader } from "@/components/PageHeader";
import { TaskRunsView } from "@/components/TaskRunsView";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";

type TaskOption = { id: number; name: string };

const TABS = [
  { value: "task-runs", label: "Task Runs", icon: Play },
  { value: "node-runs", label: "Node Runs", icon: ListChecks },
] as const;

type TabValue = (typeof TABS)[number]["value"];

export function RunsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab: TabValue = searchParams.get("tab") === "node-runs" ? "node-runs" : "task-runs";
  const [tasks, setTasks] = useState<TaskOption[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch("/dags");
        if (!response.ok) return;
        const body: unknown = await response.json().catch(() => null);
        if (cancelled || !Array.isArray(body)) return;
        const parsed: TaskOption[] = [];
        for (const item of body) {
          if (!item || typeof item !== "object") continue;
          const row = item as Record<string, unknown>;
          if (typeof row.id === "number" && typeof row.name === "string") {
            parsed.push({ id: row.id, name: row.name });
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

  function selectTab(value: TabValue) {
    const params = new URLSearchParams(searchParams.toString());
    if (value === "node-runs") params.set("tab", "node-runs");
    else params.delete("tab");
    const suffix = params.toString();
    router.replace(`/runs${suffix ? `?${suffix}` : ""}`, { scroll: false });
  }

  return (
    <>
      <PageHeader
        title="Runs"
        description="Formal runs newest first across tasks. Debug and test runs stay in each task's Run history."
      />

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
        <NodeRunsView tasks={tasks} />
      </div>
    </>
  );
}
