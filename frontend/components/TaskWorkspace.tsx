"use client";

import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Folder,
  Layers,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";

import { DesignView } from "@/components/DesignView";
import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { TaskHistoryPanel } from "@/components/TaskHistoryPanel";
import { TaskRunPanel } from "@/components/TaskRunPanel";
import { useSession } from "@/components/SessionGate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { App, Select } from "@/components/ui/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { clampPage, pageSlice } from "@/lib/pagination";
import { formatInZone } from "@/lib/runDisplay";
import {
  hasTaskPermission,
  isGlobalAdmin,
  isSessionEnding,
  type TaskPermission,
} from "@/lib/session";
import {
  buildExplorerTree,
  statusToneClass,
  taskStatusTone,
  type ExplorerFolder,
  type ExplorerTask,
} from "@/lib/taskWorkspace";
import { cn } from "@/lib/utils";

type TaskRow = ExplorerTask & {
  concurrency: number;
  published?: boolean;
  schedule_timezone?: string | null;
  schedule_next_run_at?: string | null;
  permissions?: TaskPermission[];
};

type FolderRow = ExplorerFolder & { task_count?: number };

type TaskDetail = {
  id: number;
  name: string;
  description: string | null;
  concurrency: number;
  published: boolean;
  folder_id: number | null;
  folder_name: string | null;
  permissions: TaskPermission[];
  schedule_enabled: boolean;
  schedule_next_run_at: string | null;
  schedule_timezone: string | null;
  latest_run: { id: number; status: string; created_at: string | null } | null;
};

export type WorkspaceTab = "run" | "history" | "design";

const FOLDER_PAGE_SIZE = 10;

function parseTab(value: string | undefined): WorkspaceTab {
  switch (value) {
    case "history":
    case "runs":
      return "history";
    case "design":
      return "design";
    default:
      return "run";
  }
}

export function TaskWorkspace({
  taskId,
  folderId,
  initialTab,
}: {
  taskId?: string;
  folderId?: string;
  initialTab?: string;
}) {
  const { me } = useSession();
  const router = useRouter();
  const { message } = App.useApp();
  const numericTaskId = taskId ? Number.parseInt(taskId, 10) : null;
  const selectedFolderId =
    folderId === undefined || folderId === "" || Number.isNaN(Number(folderId))
      ? null
      : Number(folderId);

  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [explorerCollapsed, setExplorerCollapsed] = useState(parseTab(initialTab) === "design");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [tab, setTab] = useState<WorkspaceTab>(parseTab(initialTab));
  const [designMounted, setDesignMounted] = useState(parseTab(initialTab) === "design");
  const [viewRunId, setViewRunId] = useState<number | null>(null);
  const [accessOpen, setAccessOpen] = useState(false);
  const [detailToken, setDetailToken] = useState(0);
  const loadedTaskId = useRef<number | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createConcurrency, setCreateConcurrency] = useState(1);
  const [createFolderId, setCreateFolderId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [draggingTaskId, setDraggingTaskId] = useState<number | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (isSessionEnding()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, folderResponse] = await Promise.all([
        apiFetch("/dags"),
        apiFetch("/folders"),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const folderBody: unknown = await folderResponse.json().catch(() => null);
      if (!taskResponse.ok) {
        setTasks([]);
        setError(explain(taskBody, taskResponse.status));
        return;
      }
      if (!Array.isArray(taskBody)) {
        setTasks([]);
        setError("Task list has an unexpected format");
        return;
      }
      setTasks(taskBody as TaskRow[]);
      setFolders(Array.isArray(folderBody) ? (folderBody as FolderRow[]) : []);
    } catch (cause: unknown) {
      setTasks([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void loadDetail();
    }, 0);

    async function loadDetail() {
      if (isSessionEnding()) {
        setDetailLoading(false);
        return;
      }
      if (numericTaskId === null || Number.isNaN(numericTaskId)) {
        loadedTaskId.current = null;
        setDetail(null);
        setDetailError(null);
        setDetailLoading(false);
        return;
      }
      setDetailLoading(true);
      setDetailError(null);
      try {
        const response = await apiFetch(`/dags/${numericTaskId}`);
        const body: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok) {
          setDetail(null);
          setDetailError(explain(body, response.status));
          return;
        }
        const next = readDetail(body);
        if (!next) {
          setDetail(null);
          setDetailError("Task response has an unexpected format");
          return;
        }
        setDetail(next);
        if (loadedTaskId.current !== next.id) {
          loadedTaskId.current = next.id;
          setViewRunId(next.latest_run?.id ?? null);
          setTab(parseTab(initialTab));
          setDesignMounted(parseTab(initialTab) === "design");
          if (parseTab(initialTab) === "design") setExplorerCollapsed(true);
        }
      } catch (cause: unknown) {
        if (cancelled) return;
        setDetail(null);
        setDetailError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [numericTaskId, initialTab, detailToken]);

  const admin = isGlobalAdmin(me);
  const canCreateFolderIds = folders
    .filter((folder) => folder.can_create_task === true)
    .map((folder) => folder.id);
  const canCreateTask = admin || canCreateFolderIds.length > 0;
  const canDesign = admin || hasTaskPermission(detail?.permissions, "task.edit");
  const canTrigger = admin || hasTaskPermission(detail?.permissions, "task.trigger");
  const canCancel = admin || hasTaskPermission(detail?.permissions, "task.cancel");
  const canAccess = admin || hasTaskPermission(detail?.permissions, "task.manage_access");

  const effectiveTab: WorkspaceTab = tab === "design" && !canDesign ? "run" : tab;
  const tree = useMemo(
    () => buildExplorerTree(tasks, folders, keyword),
    [tasks, folders, keyword],
  );
  // While a task is in flight, keep an Unassigned target reachable even when
  // every task currently sits inside a folder.
  const dragTree = useMemo(() => {
    if (draggingTaskId === null) return tree;
    if (tree.some((group) => group.id === null)) return tree;
    return [...tree, { id: null, name: "Unassigned", canCreateTask: false, tasks: [] }];
  }, [tree, draggingTaskId]);

  function canDragTask(task: ExplorerTask & { permissions?: TaskPermission[] }): boolean {
    return admin || hasTaskPermission(task.permissions, "task.edit");
  }

  function groupKey(group: { id: number | null }): string {
    return group.id === null ? "unassigned" : String(group.id);
  }

  function onTaskDragStart(
    event: DragEvent<HTMLAnchorElement>,
    task: ExplorerTask & { permissions?: TaskPermission[] },
  ) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(task.id));
    setDraggingTaskId(task.id);
  }

  function onTaskDragEnd() {
    setDraggingTaskId(null);
    setDragOverGroup(null);
  }

  function onGroupDragOver(event: DragEvent<HTMLDivElement>, key: string) {
    if (draggingTaskId === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverGroup !== key) setDragOverGroup(key);
  }

  function onGroupDragLeave(event: DragEvent<HTMLDivElement>, key: string) {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    if (dragOverGroup === key) setDragOverGroup(null);
  }

  function onGroupDrop(event: DragEvent<HTMLDivElement>, group: { id: number | null }) {
    event.preventDefault();
    const taskId = Number.parseInt(event.dataTransfer.getData("text/plain"), 10);
    setDragOverGroup(null);
    setDraggingTaskId(null);
    if (!Number.isInteger(taskId)) return;
    void moveTaskToFolder(taskId, group.id);
  }

  async function moveTaskToFolder(taskId: number, folderId: number | null) {
    const task = tasks.find((row) => row.id === taskId);
    if (!task || task.folder_id === folderId) return;
    const previous = task.folder_id;
    const rollback = () =>
      setTasks((rows) =>
        rows.map((row) => (row.id === taskId ? { ...row, folder_id: previous } : row)),
      );
    setTasks((rows) =>
      rows.map((row) => (row.id === taskId ? { ...row, folder_id: folderId } : row)),
    );
    try {
      const response = await apiFetch(`/dags/${taskId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folder_id: folderId, concurrency: task.concurrency }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        rollback();
        message.error(explain(body, response.status));
        return;
      }
      const folderName =
        folderId === null
          ? "Unassigned"
          : folders.find((folder) => folder.id === folderId)?.name ?? "folder";
      message.success(`"${task.name}" moved to ${folderName}`);
      void load();
    } catch (cause: unknown) {
      rollback();
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  function openFolder(id: number) {
    if (id === selectedFolderId && numericTaskId === null) return;
    router.push(`/tasks?folder=${id}`);
  }

  function selectTab(next: WorkspaceTab) {
    if (next === "design") {
      setDesignMounted(true);
      // The DAG canvas needs the width; the rail keeps the explorer one click away.
      setExplorerCollapsed(true);
    }
    setTab(next);
    if (numericTaskId !== null) {
      router.replace(`/tasks/${numericTaskId}?tab=${next}`, { scroll: false });
    }
  }

  function viewRun(id: number) {
    setViewRunId(id);
    selectTab("run");
  }

  async function createFolder() {
    const name = window.prompt("New folder name");
    if (!name || !name.trim()) return;
    const response = await apiFetch("/folders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      message.error(explain(body, response.status));
      return;
    }
    message.success("Folder created");
    await load();
  }

  function startCreate(folder?: number | null) {
    setCreateName("");
    setCreateDescription("");
    setCreateConcurrency(1);
    setCreateFolderId(
      folder === null || folder === undefined
        ? admin
          ? ""
          : String(canCreateFolderIds[0] ?? "")
        : String(folder),
    );
    setCreateOpen(true);
  }

  async function createTask() {
    if (creating) return;
    const name = createName.trim();
    if (!name) {
      message.error("Enter a task name");
      return;
    }
    if (!Number.isInteger(createConcurrency) || createConcurrency < 1) {
      message.error("Concurrency must be an integer of at least 1");
      return;
    }
    if (!admin && createFolderId === "") {
      message.error("Choose a folder where you have task.edit");
      return;
    }
    setCreating(true);
    try {
      const response = await apiFetch("/dags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          concurrency: createConcurrency,
          description: createDescription.trim() || null,
          folder_id: createFolderId === "" ? null : Number.parseInt(createFolderId, 10),
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const createdId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      setCreateOpen(false);
      message.success("Task created");
      if (createdId === null) {
        await load();
        return;
      }
      router.push(`/tasks/${createdId}/design`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex items-start gap-4">
      {explorerCollapsed ? (
        <aside className="sticky top-20 flex w-10 shrink-0 flex-col items-center gap-2 rounded-xl border border-border bg-card py-2 shadow-sm">
          <button
            type="button"
            aria-label="Expand explorer"
            onClick={() => setExplorerCollapsed(false)}
            className="grid size-7 place-items-center rounded-md text-fg-muted outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <PanelLeftOpen className="size-4" aria-hidden="true" />
          </button>
          <span className="text-[10px] uppercase tracking-wide text-fg-muted [writing-mode:vertical-rl]">
            Explorer
          </span>
        </aside>
      ) : (
        <aside
          aria-label="Task explorer"
          className="sticky top-20 flex max-h-[calc(100vh-7rem)] w-[260px] shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm"
        >
          <div className="flex items-center justify-between gap-1 border-b border-border px-2.5 py-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-fg-muted">
              Explorer
            </span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label="Refresh tasks"
                onClick={() => void load()}
                className="grid size-7 place-items-center rounded-md text-fg-muted outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Collapse explorer"
                onClick={() => setExplorerCollapsed(true)}
                className="grid size-7 place-items-center rounded-md text-fg-muted outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <PanelLeftClose className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="space-y-2 border-b border-border p-2.5">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
                aria-hidden="true"
              />
              <Input
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="Search tasks"
                aria-label="Search tasks"
                className="h-8 pl-8 text-xs"
              />
            </div>
          </div>

          <nav aria-label="Folders and tasks" className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
            {error ? (
              <div className="px-2 py-3 text-xs text-destructive" role="alert">
                {error}
                <button
                  type="button"
                  className="ml-1 underline"
                  onClick={() => void load()}
                >
                  Retry
                </button>
              </div>
            ) : loading && tasks.length === 0 ? (
              <div className="space-y-2 px-1 py-1">
                {Array.from({ length: 6 }).map((_value, index) => (
                  <Skeleton key={index} className="h-6 w-full" />
                ))}
              </div>
            ) : tree.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-fg-muted">No matching tasks.</p>
            ) : (
              dragTree.map((group) => {
                const key = groupKey(group);
                const open = collapsedGroups[key] !== true;
                const dropActive = draggingTaskId !== null && dragOverGroup === key;
                return (
                  <div
                    key={key}
                    data-drop-folder={key}
                    onDragOver={(event) => onGroupDragOver(event, key)}
                    onDragLeave={(event) => onGroupDragLeave(event, key)}
                    onDrop={(event) => onGroupDrop(event, group)}
                    className={cn(
                      "mb-0.5 rounded-md ring-1 ring-transparent transition-[background-color,box-shadow] duration-150",
                      dropActive && "bg-primary/5 ring-primary/50",
                    )}
                  >
                    <div
                      className={cn(
                        "group flex items-center gap-1 rounded-md px-1.5 py-1 text-xs",
                        group.id !== null && group.id === selectedFolderId && numericTaskId === null
                          ? "bg-surface-2 text-foreground"
                          : "text-fg-secondary hover:bg-surface-2/60",
                      )}
                    >
                      <button
                        type="button"
                        aria-label={`${open ? "Collapse" : "Expand"} ${group.name}`}
                        aria-expanded={open}
                        onClick={() =>
                          setCollapsedGroups((current) => ({ ...current, [key]: open }))
                        }
                        className="grid size-4 shrink-0 place-items-center rounded text-fg-muted hover:text-foreground"
                      >
                        {open ? (
                          <ChevronDown className="size-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-3.5" aria-hidden="true" />
                        )}
                      </button>
                      {group.id === null ? (
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
                          <Layers className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                          <span className="truncate">{group.name}</span>
                          <span className="tabular-nums text-[10px] text-fg-muted">
                            {group.tasks.length}
                          </span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Open folder ${group.name}`}
                          onClick={() => openFolder(group.id as number)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium outline-none hover:text-foreground focus-visible:underline"
                        >
                          <Folder className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                          <span className="truncate">{group.name}</span>
                          <span className="tabular-nums text-[10px] text-fg-muted">
                            {group.tasks.length}
                          </span>
                        </button>
                      )}
                      {group.id !== null && (admin || group.canCreateTask) && open ? (
                        <button
                          type="button"
                          aria-label={`Create task in ${group.name}`}
                          onClick={() => startCreate(group.id)}
                          className="grid size-4 shrink-0 place-items-center rounded text-fg-muted opacity-0 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Plus className="size-3" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                    {open ? (
                      <ul className="ml-3 space-y-0.5 border-l border-border/70 pl-1.5">
                        {group.tasks.length === 0 ? (
                          <li className="px-2 py-1 text-[11px] text-fg-muted">No tasks</li>
                        ) : (
                          group.tasks.map((task) => (
                            <li key={task.id}>
                              <Link
                                href={`/tasks/${task.id}`}
                                aria-label={task.name}
                                aria-current={task.id === numericTaskId ? "page" : undefined}
                                draggable={canDragTask(task)}
                                data-task-id={task.id}
                                onDragStart={(event) => onTaskDragStart(event, task)}
                                onDragEnd={onTaskDragEnd}
                                onClick={(event) => {
                                  if (task.id === numericTaskId) event.preventDefault();
                                }}
                                className={cn(
                                  "flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs outline-none transition-colors",
                                  canDragTask(task) && "cursor-grab active:cursor-grabbing",
                                  task.id === numericTaskId
                                    ? "bg-primary/10 font-medium text-foreground"
                                    : "text-fg-secondary hover:bg-surface-2/70 hover:text-foreground",
                                )}
                              >
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    statusToneClass(taskStatusTone(task.latest_run?.status)),
                                  )}
                                />
                                <span className="truncate">{task.name}</span>
                                {task.published && task.schedule_enabled ? (
                                  <CalendarClock
                                    className="ml-auto size-3 shrink-0 text-fg-muted"
                                    aria-label="Scheduled"
                                  />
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

      <section className="min-w-0 flex-1">
        {numericTaskId === null ? (
          selectedFolderId === null ? (
            <OverviewPane
              tasks={tasks}
              folders={folders}
              loading={loading}
              canCreateTask={canCreateTask}
              canCreateFolder={admin}
              onCreate={() => startCreate()}
              onCreateFolder={() => void createFolder()}
            />
          ) : (
            <FolderPane
              key={selectedFolderId ?? "none"}
              folder={folders.find((folder) => folder.id === selectedFolderId) ?? null}
              tasks={tasks.filter((task) => task.folder_id === selectedFolderId)}
              canCreateTask={
                admin ||
                folders.find((folder) => folder.id === selectedFolderId)?.can_create_task === true
              }
              onCreate={() => startCreate(selectedFolderId)}
            />
          )
        ) : detailLoading && detail === null ? (
          <div className="space-y-4">
            <Skeleton className="h-9 w-64" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : detailError ? (
          <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-6">
            <p className="text-sm font-medium text-destructive">Task could not be loaded</p>
            <p className="mt-1 text-sm text-fg-secondary">{detailError}</p>
            <Button className="mt-3" size="sm" onClick={() => setDetailToken((value) => value + 1)}>
              Retry
            </Button>
          </div>
        ) : detail ? (
          <>
            <PageHeader
              title={detail.name}
              description={detail.description ?? undefined}
              tags={
                <div className="flex flex-wrap items-center gap-1.5">
                  {detail.published ? null : <Badge variant="outline">Unpublished</Badge>}
                  {detail.folder_name ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-fg-secondary">
                      <Folder className="size-3" aria-hidden="true" />
                      {detail.folder_name}
                    </span>
                  ) : null}
                  <span className="font-mono text-[11px] tabular-nums text-fg-muted">
                    task #{detail.id}
                  </span>
                </div>
              }
              extra={
                <div className="flex flex-wrap items-center gap-2">
                  {canAccess ? (
                    <Button size="sm" variant="outline" onClick={() => setAccessOpen(true)}>
                      Access
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setDetailToken((value) => value + 1);
                      void load();
                    }}
                  >
                    <RefreshCw className={cn("size-3.5", detailLoading && "animate-spin")} aria-hidden="true" />
                    Refresh
                  </Button>
                </div>
              }
              className="mb-4"
            />

            <div
              role="tablist"
              aria-label="Task workspace"
              className="mb-4 flex items-center gap-1 border-b border-border"
            >
              <WorkspaceTabButton active={effectiveTab === "run"} onClick={() => selectTab("run")}>
                Run
              </WorkspaceTabButton>
              <WorkspaceTabButton
                active={effectiveTab === "history"}
                onClick={() => selectTab("history")}
              >
                History
              </WorkspaceTabButton>
              {canDesign ? (
                <WorkspaceTabButton
                  active={effectiveTab === "design"}
                  onClick={() => selectTab("design")}
                >
                  Design
                </WorkspaceTabButton>
              ) : null}
              <div className="ml-auto flex items-center gap-2 pb-1 text-[11px] text-fg-muted">
                {detail.schedule_enabled && detail.schedule_next_run_at ? (
                  <span className="inline-flex items-center gap-1">
                    <CalendarClock className="size-3.5" aria-hidden="true" />
                    Next {formatInZone(detail.schedule_next_run_at, detail.schedule_timezone ?? "")}
                  </span>
                ) : null}
              </div>
            </div>

            {effectiveTab === "run" ? (
              <TaskRunPanel
                taskId={detail.id}
                published={detail.published}
                canTrigger={canTrigger}
                canCancel={canCancel}
                viewRunId={viewRunId}
                onViewRun={setViewRunId}
              />
            ) : null}
            {effectiveTab === "history" ? (
              <TaskHistoryPanel taskId={detail.id} onViewRun={viewRun} />
            ) : null}
            {designMounted && canDesign ? (
              <div
                className={cn(
                  "h-[calc(100vh-17rem)] min-h-[560px]",
                  effectiveTab !== "design" && "hidden",
                )}
              >
                <DesignView
                  key={detail.id}
                  dagId={String(detail.id)}
                  embedded
                  onTaskUpdated={() => {
                    void load();
                    setDetailToken((value) => value + 1);
                  }}
                  onExitDesign={() => {
                    setDesignMounted(false);
                    selectTab("run");
                  }}
                />
              </div>
            ) : null}

            {accessOpen ? (
              <TaskAccessDialog
                dagId={detail.id}
                open
                onOpenChange={(open) => {
                  if (!open) setAccessOpen(false);
                }}
                onSaved={() => setDetailToken((value) => value + 1)}
              />
            ) : null}
          </>
        ) : (
          <EmptyHint title="Task not found" hint="Pick another task in the explorer." />
        )}
      </section>

      <Dialog open={createOpen} onOpenChange={(open) => (!creating ? setCreateOpen(open) : null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>
              Create a task, then add nodes in Design and publish a version.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void createTask();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="new-task-name">Name</Label>
              <Input
                id="new-task-name"
                autoFocus
                placeholder="Task name"
                maxLength={255}
                value={createName}
                onChange={(event) => setCreateName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-task-description">Description</Label>
              <textarea
                id="new-task-description"
                placeholder="Description"
                rows={2}
                value={createDescription}
                onChange={(event) => setCreateDescription(event.target.value)}
                className="flex min-h-16 w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] duration-150 placeholder:text-fg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-task-folder">Folder</Label>
              <Select<string>
                id="new-task-folder"
                aria-label="Task folder"
                value={createFolderId}
                options={[
                  ...(admin ? [{ value: "", label: "No folder" }] : []),
                  ...folders
                    .filter((folder) => admin || folder.can_create_task === true)
                    .map((folder) => ({
                      value: String(folder.id),
                      label: folder.name,
                    })),
                ]}
                onChange={(value) => setCreateFolderId(value ?? "")}
                placeholder={admin ? "No folder" : "Select a folder"}
                style={{ width: "100%" }}
              />
              {admin ? null : (
                <p className="text-xs text-fg-muted">
                  A task must be created in a folder where you have task.edit.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-task-concurrency">Concurrency</Label>
              <Input
                id="new-task-concurrency"
                type="number"
                min={1}
                step={1}
                value={createConcurrency}
                onChange={(event) => {
                  const next = Number.parseInt(event.target.value, 10);
                  setCreateConcurrency(Number.isNaN(next) ? 1 : next);
                }}
              />
              <p className="text-xs text-fg-muted">Maximum simultaneous formal runs</p>
            </div>
            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateOpen(false)}
                disabled={creating}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={creating || (!admin && createFolderId === "")}
              >
                {creating ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                Create
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function WorkspaceTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "-mb-px inline-flex h-9 items-center border-b-2 px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
        active
          ? "border-primary text-foreground"
          : "border-transparent text-fg-muted hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function OverviewPane({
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
      <PageHeader
        title="Tasks"
        description="Pick a folder or task in the explorer. Opening a task starts on its Run tab."
        extra={
          canCreateTask || canCreateFolder ? (
            <div className="flex flex-wrap items-center gap-2">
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
          ) : null
        }
      />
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
        {canCreateFolder && tasks.length === 0 ? (
          <div className="mt-4 flex justify-center">
            <Button onClick={onCreateFolder}>
              <Folder className="size-4" aria-hidden="true" />
              New folder
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

function FolderPane({
  folder,
  tasks,
  canCreateTask,
  onCreate,
}: {
  folder: FolderRow | null;
  tasks: TaskRow[];
  canCreateTask: boolean;
  onCreate: () => void;
}) {
  const [page, setPage] = useState(1);
  const safePage = clampPage(page, tasks.length, FOLDER_PAGE_SIZE);
  const visibleTasks = pageSlice(tasks, safePage, FOLDER_PAGE_SIZE);
  return (
    <>
      <PageHeader
        title={folder?.name ?? "Folder"}
        description="Tasks in this folder. Open one to run it."
        extra={
          canCreateTask ? (
            <Button onClick={onCreate}>
              <Plus className="size-4" aria-hidden="true" />
              New task
            </Button>
          ) : null
        }
      />
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        {tasks.length === 0 ? (
          <div className="p-10">
            <EmptyHint
              title="No tasks in this folder"
              hint={canCreateTask ? "Create one here, then design and publish it." : "Ask an editor to add one."}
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
                        {task.published ? null : <Badge variant="outline">Unpublished</Badge>}
                      </span>
                      <span className="mt-0.5 flex items-center gap-2 text-[11px] text-fg-muted">
                        <span className="font-mono tabular-nums">task #{task.id}</span>
                        {task.published && task.schedule_enabled ? (
                          <span className="inline-flex items-center gap-1">
                            <CalendarClock className="size-3" aria-hidden="true" />
                            Scheduled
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

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <p className="text-[11px] uppercase tracking-wide text-fg-muted">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

function readDetail(raw: unknown): TaskDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.name !== "string") return null;
  const latest = row.latest_run;
  return {
    id: row.id,
    name: row.name,
    description: typeof row.description === "string" ? row.description : null,
    concurrency: typeof row.concurrency === "number" ? row.concurrency : 1,
    published: row.published === true,
    folder_id: typeof row.folder_id === "number" ? row.folder_id : null,
    folder_name: typeof row.folder_name === "string" ? row.folder_name : null,
    permissions: Array.isArray(row.permissions)
      ? (row.permissions.filter((item) => typeof item === "string") as TaskPermission[])
      : [],
    schedule_enabled: row.schedule_enabled === true,
    schedule_next_run_at:
      typeof row.schedule_next_run_at === "string" ? row.schedule_next_run_at : null,
    schedule_timezone: typeof row.schedule_timezone === "string" ? row.schedule_timezone : null,
    latest_run:
      latest && typeof latest === "object" && typeof (latest as { id?: unknown }).id === "number"
        ? {
            id: (latest as { id: number }).id,
            status:
              typeof (latest as { status?: unknown }).status === "string"
                ? (latest as { status: string }).status
                : "queued",
            created_at:
              typeof (latest as { created_at?: unknown }).created_at === "string"
                ? (latest as { created_at: string }).created_at
                : null,
          }
        : null,
  };
}

function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown };
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
