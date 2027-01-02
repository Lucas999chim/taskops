"use client";

import { CalendarClock, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { Badge } from "@/components/ui/badge";
import {
  FOLDER_PAGE_SIZE,
  type FolderRow,
  type TaskRow,
} from "@/components/workspace/workspaceHelpers";
import { clampPage, pageSlice } from "@/lib/pagination";
import { statusToneClass, taskStatusTone } from "@/lib/taskWorkspace";
import { cn } from "@/lib/utils";

export function FolderPane({
  folder,
  tasks,
  canCreateTask,
  schedulerPaused,
}: {
  folder: FolderRow | null;
  tasks: TaskRow[];
  canCreateTask: boolean;
  schedulerPaused: boolean;
}) {
  const [page, setPage] = useState(1);
  const safePage = clampPage(page, tasks.length, FOLDER_PAGE_SIZE);
  const visibleTasks = pageSlice(tasks, safePage, FOLDER_PAGE_SIZE);
  return (
    <>
      <PageHeader title={folder?.name ?? "Folder"} />
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        {tasks.length === 0 ? (
          <div className="p-10">
            <EmptyHint
              title="No tasks in this folder"
              hint={
                canCreateTask
                  ? "Use + New in the explorer to add or import a task here."
                  : "Ask an editor to add one."
              }
            />
          </div>
        ) : (
          <>
            <ul data-testid="folder-task-list" className="divide-y divide-border">
              {visibleTasks.map((task) => (
                <li key={task.id}>
                  <Link
                    href={`/tasks/${task.id}`}
                    className="flex items-center gap-3 px-4 py-3 outline-none transition-colors hover:bg-surface-2/60 focus-visible:bg-surface-2"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        statusToneClass(taskStatusTone(task.latest_run?.status)),
                      )}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">{task.name}</span>
                        {task.is_enabled === false ? (
                          <Badge
                            variant="outline"
                            className="border-border bg-surface-2 text-[11px] font-medium text-fg-muted"
                          >
                            Disabled
                          </Badge>
                        ) : null}
                        {task.published ? null : <Badge variant="outline">Unpublished</Badge>}
                      </span>
                      <span className="mt-0.5 flex items-center gap-2 text-[11px] text-fg-muted">
                        <span className="font-mono tabular-nums">task {task.id}</span>
                        {task.is_enabled !== false && task.published && task.schedule_enabled ? (
                          <span className="inline-flex items-center gap-1">
                            <CalendarClock className="size-3" aria-hidden="true" />
                            Scheduled
                            {schedulerPaused ? (
                              <span
                                data-testid="task-list-paused"
                                title="Scheduler paused for maintenance"
                                className="rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                              >
                                Paused
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    {task.latest_run ? <StatusTag status={task.latest_run.status} /> : null}
                    <ChevronRight className="size-4 text-fg-muted" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
            <ListPager
              page={safePage}
              total={tasks.length}
              pageSize={FOLDER_PAGE_SIZE}
              disabled={false}
              onChange={setPage}
            />
          </>
        )}
      </div>
    </>
  );
}
