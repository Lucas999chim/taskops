"use client";

import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  KeyRound,
  Layers,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import type {
  DragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EXPLORER_MIN_WIDTH,
  groupKey,
  type TaskRow,
  type WorkspaceTab,
} from "@/components/workspace/workspaceHelpers";
import { canDropOnExplorerGroup } from "@/lib/editorAccess";
import type { TaskPermission } from "@/lib/session";
import {
  statusToneClass,
  taskStatusTone,
  type ExplorerTask,
} from "@/lib/taskWorkspace";
import { cn } from "@/lib/utils";

type ExplorerGroup = {
  id: number | null;
  name: string;
  canCreateTask: boolean;
  tasks: (ExplorerTask & {
    is_enabled?: boolean;
    published?: boolean;
    permissions?: TaskPermission[];
  })[];
};

export function WorkspaceExplorer({
  isMobile,
  explorerCollapsed,
  explorerWidth,
  explorerMax,
  resizingExplorer,
  admin,
  canCreateTask,
  defaultActionFolderId,
  keyword,
  loading,
  error,
  showExplorerSkeleton,
  tasks,
  tree,
  dragTree,
  collapsedGroups,
  selectedFolderId,
  numericTaskId,
  effectiveTab,
  schedulerPaused,
  draggingTaskId,
  dragOverGroup,
  draggingFolderId,
  onKeywordChange,
  onCollapseExplorer,
  onExpandExplorer,
  onCloseMobileExplorer,
  onStartExplorerResize,
  onResetExplorerWidth,
  onResizeExplorerWithKeyboard,
  onStartCreate,
  onOpenImport,
  onOpenCreateFolder,
  onReload,
  onToggleGroup,
  onOpenFolder,
  onOpenRenameFolder,
  onOpenFolderAccess,
  onDeleteFolder,
  canDragTask,
  onTaskDragStart,
  onTaskDragEnd,
  onGroupDragOver,
  onGroupDragLeave,
  onGroupDrop,
}: {
  isMobile: boolean;
  explorerCollapsed: boolean;
  explorerWidth: number;
  explorerMax: number;
  resizingExplorer: boolean;
  admin: boolean;
  canCreateTask: boolean;
  defaultActionFolderId: number | null;
  keyword: string;
  loading: boolean;
  error: string | null;
  showExplorerSkeleton: boolean;
  tasks: TaskRow[];
  tree: ExplorerGroup[];
  dragTree: ExplorerGroup[];
  collapsedGroups: Record<string, boolean>;
  selectedFolderId: number | null;
  numericTaskId: number | null;
  effectiveTab: WorkspaceTab;
  schedulerPaused: boolean;
  draggingTaskId: number | null;
  dragOverGroup: string | null;
  draggingFolderId: number | null;
  onKeywordChange: (value: string) => void;
  onCollapseExplorer: () => void;
  onExpandExplorer: () => void;
  onCloseMobileExplorer: () => void;
  onStartExplorerResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResetExplorerWidth: () => void;
  onResizeExplorerWithKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onStartCreate: (folder?: number | null) => void;
  onOpenImport: (folderId: number | null) => void;
  onOpenCreateFolder: () => void;
  onReload: () => void;
  onToggleGroup: (key: string, open: boolean) => void;
  onOpenFolder: (id: number) => void;
  onOpenRenameFolder: (folder: { id: number; name: string }) => void;
  onOpenFolderAccess: (folder: { id: number; name: string }) => void;
  onDeleteFolder: (folder: { id: number; name: string }) => void;
  canDragTask: (task: ExplorerTask & { permissions?: TaskPermission[] }) => boolean;
  onTaskDragStart: (
    event: DragEvent<HTMLAnchorElement>,
    task: ExplorerTask & { permissions?: TaskPermission[] },
  ) => void;
  onTaskDragEnd: () => void;
  onGroupDragOver: (
    event: DragEvent<HTMLDivElement>,
    group: { id: number | null; canCreateTask: boolean },
    key: string,
  ) => void;
  onGroupDragLeave: (event: DragEvent<HTMLDivElement>, key: string) => void;
  onGroupDrop: (
    event: DragEvent<HTMLDivElement>,
    group: { id: number | null; canCreateTask: boolean },
  ) => void;
}) {
  return (
    <>
      {isMobile && !explorerCollapsed ? (
        <div
          aria-hidden="true"
          onClick={onCollapseExplorer}
          className="fixed inset-x-0 bottom-0 top-[52px] z-30 bg-black/40"
        />
      ) : null}

      {explorerCollapsed ? (
        isMobile ? (
          <button
            type="button"
            aria-label="Expand explorer"
            onClick={onExpandExplorer}
            className="fixed left-2 top-[60px] z-30 inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-xs font-medium text-fg-secondary shadow-sm outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <PanelLeftOpen className="size-4" aria-hidden="true" />
            Explorer
          </button>
        ) : (
          <aside className="flex h-full w-10 shrink-0 flex-col items-center border-r border-border bg-surface py-2">
            <button
              type="button"
              aria-label="Expand explorer"
              onClick={onExpandExplorer}
              className="grid size-8 place-items-center rounded-lg text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <PanelLeftOpen className="size-4" aria-hidden="true" />
            </button>
            <span className="mt-1.5 text-xs tracking-wide text-fg-muted [writing-mode:vertical-rl]">
              Explorer
            </span>
          </aside>
        )
      ) : (
        <aside
          aria-label="Task explorer"
          style={{ width: isMobile ? "min(280px, 85vw)" : explorerWidth }}
          className={cn(
            "z-40 flex h-full min-h-0 shrink-0 flex-col bg-surface",
            isMobile
              ? "fixed bottom-0 left-0 top-[52px] border-r border-border shadow-2xl"
              : "relative border-r border-border",
          )}
        >
          <div className="flex shrink-0 flex-col gap-2.5 border-b border-border px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              {canCreateTask || admin ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      data-testid="explorer-new-menu-trigger"
                      className="h-8 gap-1.5 px-3 text-[13px] font-medium"
                    >
                      <Plus className="size-4" aria-hidden="true" />
                      New
                      <ChevronDown className="size-3.5 opacity-80" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    sideOffset={6}
                    collisionPadding={8}
                    className="w-56"
                    data-testid="explorer-new-menu"
                  >
                    {canCreateTask ? (
                      <>
                        <DropdownMenuItem
                          className="items-start gap-2.5 px-2.5 py-2"
                          onSelect={() => {
                            if (isMobile) onCloseMobileExplorer();
                            onStartCreate(defaultActionFolderId);
                          }}
                        >
                          <Plus className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                          <span className="flex min-w-0 flex-col">
                            <span className="text-[13px] font-medium leading-5 text-foreground">
                              New task
                            </span>
                            <span className="text-xs leading-4 text-fg-muted">
                              Blank workflow
                            </span>
                          </span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="items-start gap-2.5 px-2.5 py-2"
                          onSelect={() => {
                            if (isMobile) onCloseMobileExplorer();
                            onOpenImport(defaultActionFolderId);
                          }}
                        >
                          <Upload
                            className="mt-0.5 size-4 shrink-0 text-fg-secondary"
                            aria-hidden="true"
                          />
                          <span className="flex min-w-0 flex-col">
                            <span className="text-[13px] font-medium leading-5 text-foreground">
                              Import JSON
                            </span>
                            <span className="text-xs leading-4 text-fg-muted">
                              From exported file
                            </span>
                          </span>
                        </DropdownMenuItem>
                      </>
                    ) : null}
                    {canCreateTask && admin ? <DropdownMenuSeparator /> : null}
                    {admin ? (
                      <DropdownMenuItem
                        className="items-start gap-2.5 px-2.5 py-2"
                        onSelect={() => {
                          if (isMobile) onCloseMobileExplorer();
                          onOpenCreateFolder();
                        }}
                      >
                        <FolderPlus
                          className="mt-0.5 size-4 shrink-0 text-fg-secondary"
                          aria-hidden="true"
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="text-[13px] font-medium leading-5 text-foreground">
                            New folder
                          </span>
                          <span className="text-xs leading-4 text-fg-muted">
                            Group tasks
                          </span>
                        </span>
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="pl-1 text-[13px] font-semibold text-fg-secondary">Tasks</span>
              )}
              <button
                type="button"
                aria-label="Collapse explorer"
                onClick={onCollapseExplorer}
                className="ml-auto grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <PanelLeftClose className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="relative min-w-0 w-full">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
                aria-hidden="true"
              />
              <Input
                value={keyword}
                onChange={(event) => onKeywordChange(event.target.value)}
                placeholder="Filter tasks…"
                aria-label="Filter tasks"
                className="h-8 w-full rounded-lg border-border bg-surface pl-8 pr-2.5 text-[13px] shadow-sm focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-between gap-1 px-3 pb-1.5 pt-2.5">
            <span className="text-xs font-semibold tracking-wide text-fg-muted">
              Folders
            </span>
            {numericTaskId === null ? (
              <button
                type="button"
                aria-label="Refresh tasks"
                onClick={onReload}
                className="grid size-8 place-items-center rounded-lg text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <nav aria-label="Folders and tasks" className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {error ? (
              <div className="px-2 py-3 text-[13px] text-destructive" role="alert">
                {error}
                <button
                  type="button"
                  className="ml-1 underline underline-offset-2 focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={onReload}
                >
                  Retry
                </button>
              </div>
            ) : showExplorerSkeleton ? (
              <div className="space-y-2 px-1 py-1">
                {Array.from({ length: 6 }).map((_value, index) => (
                  <Skeleton key={index} className="h-8 w-full rounded-lg" />
                ))}
              </div>
            ) : loading && tasks.length === 0 ? null : tree.length === 0 ? (
              <p className="px-2 py-6 text-center text-[13px] text-fg-muted">No matching tasks.</p>
            ) : (
              dragTree.map((group) => {
                const key = groupKey(group);
                const open = collapsedGroups[key] !== true;
                const dropActive =
                  draggingTaskId !== null &&
                  dragOverGroup === key &&
                  canDropOnExplorerGroup(group, admin, draggingFolderId);
                return (
                  <div
                    key={key}
                    data-drop-folder={key}
                    onDragOver={(event) => onGroupDragOver(event, group, key)}
                    onDragLeave={(event) => onGroupDragLeave(event, key)}
                    onDrop={(event) => onGroupDrop(event, group)}
                    className={cn(
                      "mb-1 rounded-lg ring-1 ring-transparent transition-[background-color,box-shadow] duration-150",
                      dropActive && "bg-primary/5 ring-primary/50",
                    )}
                  >
                    <div
                      data-active={
                        group.id !== null &&
                        group.id === selectedFolderId &&
                        numericTaskId === null
                          ? "true"
                          : undefined
                      }
                      className={cn(
                        "group/row flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] transition-colors",
                        group.id !== null && group.id === selectedFolderId && numericTaskId === null
                          ? "bg-primary/10 font-medium text-primary shadow-sm ring-1 ring-inset ring-primary/15"
                          : "text-fg-secondary hover:bg-surface-2/80",
                      )}
                    >
                      <button
                        type="button"
                        aria-label={`${open ? "Collapse" : "Expand"} ${group.name}`}
                        aria-expanded={open}
                        onClick={() => onToggleGroup(key, open)}
                        className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        {open ? (
                          <ChevronDown className="size-4" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-4" aria-hidden="true" />
                        )}
                      </button>
                      {group.id === null ? (
                        <span className="flex min-w-0 flex-1 items-center gap-2 font-medium">
                          <Layers className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{group.name}</span>
                          <span className="ml-auto shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-xs tabular-nums leading-4 text-fg-muted">
                            {group.tasks.length}
                          </span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Open folder ${group.name}`}
                          onClick={() => onOpenFolder(group.id as number)}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left font-medium outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 focus-visible:ring-offset-surface"
                        >
                          <Folder className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{group.name}</span>
                          <span className="ml-auto shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-xs tabular-nums leading-4 text-fg-muted">
                            {group.tasks.length}
                          </span>
                        </button>
                      )}
                      {group.id !== null && (admin || group.canCreateTask) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Folder actions for ${group.name}`}
                              className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted opacity-0 transition-opacity hover:bg-surface-2 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 group-hover/row:opacity-100 data-[state=open]:opacity-100"
                            >
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" className="w-44">
                            {admin || group.canCreateTask ? (
                              <DropdownMenuItem onSelect={() => onStartCreate(group.id)}>
                                <Plus className="size-3.5" aria-hidden="true" />
                                New task
                              </DropdownMenuItem>
                            ) : null}
                            {admin ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  onSelect={() =>
                                    onOpenRenameFolder({ id: group.id as number, name: group.name })
                                  }
                                >
                                  <Pencil className="size-3.5" aria-hidden="true" />
                                  Rename
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() =>
                                    onOpenFolderAccess({ id: group.id as number, name: group.name })
                                  }
                                >
                                  <KeyRound className="size-3.5" aria-hidden="true" />
                                  Access
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() =>
                                    onDeleteFolder({ id: group.id as number, name: group.name })
                                  }
                                >
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                  Delete folder
                                </DropdownMenuItem>
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </div>
                    {open ? (
                      <ul className="ml-3.5 space-y-0.5 border-l border-border/70 pl-2">
                        {group.tasks.length === 0 ? (
                          <li className="px-2 py-1.5 text-xs text-fg-muted">No tasks</li>
                        ) : (
                          group.tasks.map((task) => (
                            <li key={task.id}>
                              <Link
                                href={`/tasks/${task.id}${
                                  effectiveTab === "run" ? "" : `?tab=${effectiveTab}`
                                }`}
                                aria-label={task.name}
                                aria-current={task.id === numericTaskId ? "page" : undefined}
                                draggable={canDragTask(task)}
                                data-task-id={task.id}
                                onDragStart={(event) => onTaskDragStart(event, task)}
                                onDragEnd={onTaskDragEnd}
                                onClick={(event) => {
                                  if (task.id === numericTaskId) {
                                    event.preventDefault();
                                  }
                                  if (isMobile) onCloseMobileExplorer();
                                }}
                                className={cn(
                                  "relative flex min-w-0 items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-2 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 focus-visible:ring-offset-surface",
                                  canDragTask(task) && "cursor-grab active:cursor-grabbing",
                                  task.id === numericTaskId
                                    ? "bg-primary/10 font-medium text-primary shadow-sm ring-1 ring-inset ring-primary/15"
                                    : "text-fg-secondary hover:bg-surface-2/80 hover:text-foreground",
                                )}
                              >
                                {task.id === numericTaskId ? (
                                  <span
                                    aria-hidden="true"
                                    className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-primary"
                                  />
                                ) : null}
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    statusToneClass(taskStatusTone(task.latest_run?.status)),
                                  )}
                                />
                                <span className="min-w-0 flex-1 truncate">{task.name}</span>
                                {task.is_enabled === false ? (
                                  <Badge
                                    variant="outline"
                                    data-testid="explorer-task-disabled"
                                    className="ml-auto shrink-0 border-border bg-surface/80 px-1.5 py-0 text-xs font-medium leading-5 text-fg-muted"
                                  >
                                    Disabled
                                  </Badge>
                                ) : task.published && task.schedule_enabled ? (
                                  <span className="ml-auto flex shrink-0 items-center gap-1">
                                    <CalendarClock
                                      className="size-3.5 shrink-0 text-fg-muted"
                                      aria-label="Scheduled"
                                    />
                                    {schedulerPaused ? (
                                      <span
                                        data-testid="task-explorer-paused"
                                        title="Scheduler paused for maintenance"
                                        className="rounded-full border border-amber-300 bg-amber-50 px-1.5 text-xs font-medium leading-5 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                                      >
                                        Paused
                                      </span>
                                    ) : null}
                                  </span>
                                ) : null}
                              </Link>
                            </li>
                          ))
                        )}
                      </ul>
                    ) : null}
                  </div>
                );
              })
            )}
          </nav>
        </aside>
      )}

      {!explorerCollapsed && !isMobile ? (
        <div
          role="separator"
          aria-label="Resize explorer"
          aria-orientation="vertical"
          aria-valuemin={EXPLORER_MIN_WIDTH}
          aria-valuemax={explorerMax}
          aria-valuenow={explorerWidth}
          tabIndex={0}
          onPointerDown={onStartExplorerResize}
          onDoubleClick={onResetExplorerWidth}
          onKeyDown={onResizeExplorerWithKeyboard}
          className={cn(
            "group relative z-20 -mx-0.5 w-1 shrink-0 cursor-col-resize touch-none select-none outline-none focus-visible:bg-primary/20",
            resizingExplorer && "bg-primary/20",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-primary/60",
              resizingExplorer && "bg-primary/70",
            )}
          />
        </div>
      ) : null}
    </>
  );
}
