"use client";

import { Folder, Plus } from "lucide-react";

import { EmptyHint } from "@/components/EmptyHint";
import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import type { FolderRow, TaskRow } from "@/components/workspace/workspaceHelpers";

export function OverviewPane({
  tasks,
  folders,
  loading,
  canCreateTask,
  canCreateFolder,
  onCreate,
  onCreateFolder,
}: {
  tasks: TaskRow[];
  folders: FolderRow[];
  loading: boolean;
  canCreateTask: boolean;
  canCreateFolder: boolean;
  onCreate: () => void;
  onCreateFolder: () => void;
}) {
  const scheduled = tasks.filter((task) => task.published && task.schedule_enabled).length;
  const failing = tasks.filter((task) => task.latest_run?.status === "failed").length;
  return (
    <>
      <PageHeader title="Tasks" />
      <div className="grid gap-3 sm:grid-cols-3">
        <Kpi label="Tasks" value={loading ? "—" : String(tasks.length)} />
        <Kpi label="Folders" value={loading ? "—" : String(folders.length)} />
        <Kpi label="Scheduled" value={loading ? "—" : String(scheduled)} />
      </div>
      {failing > 0 ? (
        <p className="mt-3 text-xs text-destructive">{failing} task(s) last run failed.</p>
      ) : null}
      <div className="mt-6 rounded-xl border border-border bg-card p-6">
        <EmptyHint
          title={tasks.length === 0 ? "No tasks yet" : "Choose a task"}
          hint={
            tasks.length === 0
              ? "Create a folder for this workspace, then add the first task inside it."
              : "The explorer on the left lists folders and tasks. Open a task to run it and read its segmented terminal log."
          }
        />
        {tasks.length === 0 && (canCreateFolder || canCreateTask) ? (
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {canCreateFolder ? (
              <Button variant="outline" onClick={onCreateFolder}>
                <Folder className="size-4" aria-hidden="true" />
                New folder
              </Button>
            ) : null}
            {canCreateTask ? (
              <Button onClick={onCreate}>
                <Plus className="size-4" aria-hidden="true" />
                New task
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <p className="text-[11px] tracking-wide text-fg-muted">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}
