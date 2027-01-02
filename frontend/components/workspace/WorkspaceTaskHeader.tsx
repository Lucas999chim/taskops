"use client";

import {
  CalendarClock,
  Copy,
  Download,
  Folder,
  MoreHorizontal,
  Power,
  RefreshCw,
} from "lucide-react";

import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  scheduleLabel,
  type TaskDetail,
  type TaskSchedule,
  type WorkspaceTab,
} from "@/components/workspace/workspaceHelpers";
import { WorkspaceTabButton } from "@/components/workspace/WorkspaceTabButton";
import { formatInZone } from "@/lib/runDisplay";
import { cn } from "@/lib/utils";

export function WorkspaceTaskHeader({
  displayedDetail,
  displayedSchedule,
  detailLoading,
  schedulerPaused,
  canDesign,
  canAccess,
  canCreateTask,
  togglingEnabled,
  effectiveTab,
  designDirty,
  onDisableConfirm,
  onEnableTask,
  onOpenAccess,
  onRefresh,
  onExport,
  onOpenClone,
  onSelectTab,
}: {
  displayedDetail: TaskDetail;
  displayedSchedule: TaskSchedule | null;
  detailLoading: boolean;
  schedulerPaused: boolean;
  canDesign: boolean;
  canAccess: boolean;
  canCreateTask: boolean;
  togglingEnabled: boolean;
  effectiveTab: WorkspaceTab;
  designDirty: boolean;
  onDisableConfirm: () => void;
  onEnableTask: () => void;
  onOpenAccess: () => void;
  onRefresh: () => void;
  onExport: () => void;
  onOpenClone: () => void;
  onSelectTab: (tab: WorkspaceTab) => void;
}) {
  return (
    <>
      <PageHeader
        title={displayedDetail.name}
        description={displayedDetail.description ?? undefined}
        tags={
          <div
            data-testid="task-header-tags"
            className="flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1.5"
          >
            {displayedDetail.is_enabled === false ? (
              <Badge
                variant="outline"
                data-testid="task-disabled-badge"
                className="border-border bg-surface-2 text-[11px] font-medium text-fg-muted"
              >
                Disabled
              </Badge>
            ) : null}
            {displayedDetail.published ? null : <Badge variant="outline">Unpublished</Badge>}
            <div
              data-testid="task-header-meta"
              className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-5 text-fg-muted"
            >
              {displayedDetail.folder_name ? (
                <>
                  <span
                    data-testid="task-folder-badge"
                    className="inline-flex min-w-0 max-w-full items-center gap-1"
                  >
                    <Folder className="size-3 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {displayedDetail.folder_name}
                    </span>
                  </span>
                  <span
                    data-testid="task-meta-separator"
                    aria-hidden="true"
                    className="text-fg-muted/60"
                  >
                    ·
                  </span>
                </>
              ) : null}
              <span
                data-testid="task-schedule"
                className="inline-flex min-w-0 max-w-full items-center gap-1"
              >
                <CalendarClock className="size-3 shrink-0" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {scheduleLabel(displayedSchedule)}
                </span>
              </span>
              <span
                data-testid="task-meta-separator"
                aria-hidden="true"
                className="text-fg-muted/60"
              >
                ·
              </span>
              <span
                data-testid="task-id"
                className="shrink-0 font-mono tabular-nums text-fg-muted/80"
              >
                #{displayedDetail.id}
              </span>
            </div>
          </div>
        }
        extra={
          <div className="flex flex-wrap items-center gap-2">
            {canDesign ? (
              <div
                data-testid="task-enabled-control"
                className="inline-flex h-8 items-center gap-2 rounded-md border border-border bg-surface px-2.5"
              >
                <Power
                  className={cn(
                    "size-3.5",
                    displayedDetail.is_enabled ? "text-fg-secondary" : "text-fg-muted",
                  )}
                  aria-hidden="true"
                />
                <button
                  type="button"
                  role="switch"
                  aria-checked={displayedDetail.is_enabled}
                  aria-label="Task enabled"
                  data-testid="task-enabled-switch"
                  disabled={togglingEnabled}
                  onClick={() => {
                    if (togglingEnabled) return;
                    if (displayedDetail.is_enabled) {
                      onDisableConfirm();
                    } else {
                      onEnableTask();
                    }
                  }}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-60",
                    displayedDetail.is_enabled ? "bg-primary" : "bg-zinc-300 dark:bg-zinc-600",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "inline-block size-4 rounded-full bg-white shadow-sm transition-transform",
                      displayedDetail.is_enabled ? "translate-x-4" : "translate-x-0.5",
                    )}
                  />
                </button>
                <span
                  data-testid="task-enabled-state"
                  className={cn(
                    "text-xs font-medium",
                    displayedDetail.is_enabled ? "text-fg-secondary" : "text-fg-muted",
                  )}
                >
                  {displayedDetail.is_enabled ? "Enabled" : "Disabled"}
                </span>
              </div>
            ) : null}
            {canAccess ? (
              <Button size="sm" variant="outline" onClick={onOpenAccess}>
                Access
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={onRefresh}>
              <RefreshCw className={cn("size-3.5", detailLoading && "animate-spin")} aria-hidden="true" />
              Refresh
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon"
                  variant="outline"
                  className="size-8"
                  aria-label="Task actions"
                >
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={onExport}>
                  <Download className="size-4" aria-hidden="true" />
                  Export JSON
                </DropdownMenuItem>
                {canCreateTask ? (
                  <DropdownMenuItem onSelect={onOpenClone}>
                    <Copy className="size-4" aria-hidden="true" />
                    Clone
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
        className="mb-4"
      />

      <div
        role="tablist"
        aria-label="Task workspace"
        className="mb-4 flex items-center gap-1 border-b border-border"
      >
        <WorkspaceTabButton active={effectiveTab === "run"} onClick={() => onSelectTab("run")}>
          Run
        </WorkspaceTabButton>
        <WorkspaceTabButton
          active={effectiveTab === "history"}
          onClick={() => onSelectTab("history")}
        >
          History
        </WorkspaceTabButton>
        {canDesign ? (
          <WorkspaceTabButton
            active={effectiveTab === "design"}
            onClick={() => onSelectTab("design")}
          >
            Design
            {designDirty ? (
              <span
                aria-hidden="true"
                data-testid="design-tab-dirty"
                className="ml-1.5 inline-block size-1.5 rounded-full bg-amber-500"
              />
            ) : null}
          </WorkspaceTabButton>
        ) : null}
        <div className="ml-auto flex items-center gap-2 pb-1 text-[11px] text-fg-muted">
          {displayedDetail.is_enabled !== false &&
          displayedDetail.schedule_enabled &&
          displayedDetail.schedule_next_run_at ? (
            <span data-testid="task-next-run" className="inline-flex items-center gap-1">
              <CalendarClock className="size-3.5" aria-hidden="true" />
              Next{" "}
              {formatInZone(
                displayedDetail.schedule_next_run_at,
                displayedDetail.schedule_timezone ?? "",
              )}
              {schedulerPaused ? (
                <span
                  data-testid="task-header-paused"
                  title="Scheduler paused for maintenance"
                  className="ml-1 inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                >
                  Paused
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    </>
  );
}
