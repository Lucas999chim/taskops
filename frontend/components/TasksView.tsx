"use client";

import {
  CalendarClock,
  Copy,
  Download,
  Folder,
  History,
  KeyRound,
  Loader2,
  MoreHorizontal,
  PencilRuler,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Select } from "@/components/ui/kit";

import { EmptyHint } from "@/components/EmptyHint";
import { CloneTaskDialog } from "@/components/CloneTaskDialog";
import { ImportTaskDialog } from "@/components/ImportTaskDialog";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { useSession } from "@/components/SessionGate";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { TaskDescriptionText } from "@/components/TaskDescriptionText";
import { useTriggerRun } from "@/components/TriggerRunModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { apiFetch } from "@/lib/api";
import { formatInMacau, formatInZone, formatRelativeTime } from "@/lib/runDisplay";
import { taskMoveFolderTargets } from "@/lib/editorAccess";
import { hasTaskPermission, isGlobalAdmin, type TaskPermission } from "@/lib/session";
import { downloadTaskExport } from "@/lib/taskTransfer";
import { cn } from "@/lib/utils";

type RunSummary = {
  id: number;
  status: string;
  created_at: string | null;
};

type TaskRow = {
  id: number;
  name: string;
  concurrency: number;
  is_enabled?: boolean;
  published: boolean;
  schedule_enabled?: boolean;
  schedule_timezone?: string | null;
  schedule_next_run_at?: string | null;
  updated_at: string | null;
  description: string | null;
  folder_id: number | null;
  folder_name: string | null;
  permissions: TaskPermission[];
  latest_run: RunSummary | null;
};

type FolderRow = {
  id: number;
  name: string;
  task_count: number;
  can_create_task?: boolean;
};

type QuickFilter = "all" | "scheduled" | "latest_failed";

const QUICK_FILTERS: { label: string; value: QuickFilter }[] = [
  { label: "All", value: "all" },
  { label: "Scheduled", value: "scheduled" },
  { label: "Latest failed", value: "latest_failed" },
];

function nextRunTitle(row: TaskRow): string {
  const when = row.schedule_next_run_at;
  if (!when) return "Schedule is on";
  const zone = row.schedule_timezone?.trim() ?? "";
  if (!zone) return `Next run ${when}`;
  return `Next run ${formatInZone(when, zone)}`;
}

function matchesQuickFilter(row: TaskRow, filter: QuickFilter): boolean {
  if (filter === "scheduled") return row.published && row.schedule_enabled === true;
  if (filter === "latest_failed") return row.latest_run?.status === "failed";
  return true;
}

export function TasksView() {
  const { message, modal } = App.useApp();
  const router = useRouter();
  const { me } = useSession();
  const schedulerPaused = me?.scheduler_paused?.paused === true;
  const [keyword, setKeyword] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
  const [folderFilter, setFolderFilter] = useState<string>("all");
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [accessTask, setAccessTask] = useState<TaskRow | null>(null);
  const [movingId, setMovingId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createConcurrency, setCreateConcurrency] = useState(1);
  const [createFolderId, setCreateFolderId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [cloneTask, setCloneTask] = useState<TaskRow | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [response, folderResponse] = await Promise.all([
        apiFetch("/dags"),
        apiFetch("/folders"),
      ]);
      const body: unknown = await response.json().catch(() => null);
      const folderBody: unknown = await folderResponse.json().catch(() => null);
      if (!response.ok) {
        setTasks([]);
        setError(explain(body, response.status));
        return;
      }
      if (!Array.isArray(body)) {
        setTasks([]);
        setError("Task list has an unexpected format");
        return;
      }
      setTasks(body as TaskRow[]);
      setFolders(Array.isArray(folderBody) ? (folderBody as FolderRow[]) : []);
      setNow(Date.now());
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
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const { openRun, triggeringId, modal: triggerModal } = useTriggerRun(load);
  const admin = isGlobalAdmin(me);
  const canCreateFolderIds = folders
    .filter((folder) => folder.can_create_task === true)
    .map((folder) => folder.id);
  const canCreateTask = admin || canCreateFolderIds.length > 0;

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
      setCreateName("");
      setCreateDescription("");
      setCreateFolderId("");
      if (createdId === null) {
        message.success("Task created");
        await load();
        return;
      }
      message.success("Task created");
      router.push(`/tasks/${createdId}?tab=design`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCreating(false);
    }
  }

  async function moveToFolder(row: TaskRow, folderId: number | null) {
    setMovingId(row.id);
    try {
      const response = await apiFetch(`/dags/${row.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ concurrency: row.concurrency, folder_id: folderId }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success(folderId === null ? "Task removed from its folder" : "Task moved");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setMovingId(null);
    }
  }

  async function removeTask(row: TaskRow) {
    const response = await apiFetch(`/dags/${row.id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 204) {
      message.error(explain(await response.json().catch(() => null), response.status));
      return;
    }
    message.success("Task deleted");
    await load();
  }

  async function exportTask(row: TaskRow) {
    try {
      await downloadTaskExport(row.id, row.name);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Export failed");
    }
  }

  function navigateToNewTask(taskId: number) {
    router.push(`/tasks/${taskId}?tab=design`);
  }

  const needle = keyword.trim().toLowerCase();
  const rows = useMemo(
    () =>
      tasks.filter(
        (task) =>
          matchesQuickFilter(task, quickFilter) &&
          (folderFilter === "all" ||
            (folderFilter === "none" && task.folder_id === null) ||
            String(task.folder_id) === folderFilter) &&
          (needle === "" ||
            task.name.toLowerCase().includes(needle) ||
            String(task.id).includes(needle)),
      ),
    [folderFilter, needle, quickFilter, tasks],
  );

  const counts = useMemo(
    () => ({
      all: tasks.length,
      scheduled: tasks.filter((task) => task.published && task.schedule_enabled === true).length,
      latest_failed: tasks.filter((task) => task.latest_run?.status === "failed").length,
    }),
    [tasks],
  );

  const emptyTitle = error
    ? "Tasks could not be loaded"
    : tasks.length > 0
      ? "No tasks match these filters"
      : "No tasks yet";
  const emptyHint = error
    ? "Use Retry above to load the list again."
    : tasks.length > 0
      ? "Clear the search or quick filter to see more tasks."
      : "Create a task, then open Design and publish a version.";

  return (
    <>
      <PageHeader
        title="Tasks"
        description="Open a task for its run history and settings. Run queues a published version."
        extra={
          canCreateTask ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                <Upload className="size-4" aria-hidden="true" />
                Import JSON
              </Button>
              <Button
                onClick={() => {
                  setCreateName("");
                  setCreateDescription("");
                  setCreateConcurrency(1);
                  setCreateFolderId(
                    admin ? "" : String(canCreateFolderIds[0] ?? ""),
                  );
                  setCreateOpen(true);
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                New task
              </Button>
            </div>
          ) : null
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-72">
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
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Task filter">
          {QUICK_FILTERS.map((filter) => (
            <button
              key={filter.value}
              type="button"
              aria-pressed={quickFilter === filter.value}
              onClick={() => setQuickFilter(filter.value)}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60",
                quickFilter === filter.value
                  ? "border-foreground/15 bg-foreground text-background"
                  : "border-border bg-surface text-fg-secondary hover:bg-surface-2 hover:text-foreground",
              )}
            >
              {filter.label}
              <span
                className={cn(
                  "tabular-nums",
                  quickFilter === filter.value ? "text-background/70" : "text-fg-muted",
                )}
              >
                {counts[filter.value]}
              </span>
            </button>
          ))}
        </div>
        <Select<string>
          aria-label="Folder filter"
          value={folderFilter}
          options={[
            { value: "all", label: "All folders" },
            { value: "none", label: "No folder" },
            ...folders.map((folder) => ({
              value: String(folder.id),
              label: folder.name,
            })),
          ]}
          onChange={(value) => setFolderFilter(value ?? "all")}
          style={{ width: 180 }}
        />
        <Button
          variant="outline"
          size="sm"
          onClick={() => void load()}
          className="ml-auto"
        >
          <RefreshCw className={cn("size-4", loading && "animate-spin")} aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {error ? (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-sm text-destructive"
        >
          <span>
            <span className="font-medium">Could not load tasks.</span> {error}
          </span>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Task</TableHead>
              <TableHead className="w-[132px]">Schedule</TableHead>
              <TableHead className="w-[196px]">Latest run</TableHead>
              <TableHead className="w-[112px] text-right">Concurrency</TableHead>
              <TableHead className="w-[132px]">Updated</TableHead>
              <TableHead className="w-[214px] text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && tasks.length === 0
              ? Array.from({ length: 5 }).map((_value, index) => (
                  <TableRow key={`skeleton-${index}`} className="hover:bg-transparent">
                    <TableCell><Skeleton className="h-4 w-48" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-20 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                    <TableCell><Skeleton className="ml-auto h-4 w-8" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-16" /></TableCell>
                    <TableCell><Skeleton className="ml-auto h-8 w-36" /></TableCell>
                  </TableRow>
                ))
              : rows.map((row) => (
                  <TableRow
                    key={row.id}
                    onClick={(event) => {
                      const target = event.target as HTMLElement;
                      if (
                        target.closest(
                          'a, button, [role="menuitem"], [data-slot="dropdown-menu-content"]',
                        )
                      ) {
                        return;
                      }
                      router.push(`/tasks/${row.id}`);
                    }}
                    className="cursor-pointer"
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <Link
                          href={`/tasks/${row.id}`}
                          className="line-clamp-1 max-w-[24rem] text-sm font-medium text-foreground hover:text-primary hover:underline"
                        >
                          {row.name}
                        </Link>
                        {row.is_enabled === false ? (
                          <Badge
                            variant="outline"
                            data-testid="task-row-disabled"
                            className="border-border bg-surface-2 text-[11px] font-medium text-fg-muted"
                          >
                            Disabled
                          </Badge>
                        ) : null}
                        {row.published ? null : (
                          <Badge variant="outline" className="text-[11px]">Unpublished</Badge>
                        )}
                      </div>
                      {row.description ? (
                        <div className="mt-0.5 line-clamp-1 max-w-[30rem] text-xs text-fg-muted">
                          <TaskDescriptionText text={row.description} />
                        </div>
                      ) : null}
                      <div className="mt-0.5 flex items-center gap-2">
                        <span className="font-mono text-[11px] tabular-nums text-fg-muted">
                          task {row.id}
                        </span>
                        {row.folder_name ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-1.5 py-0.5 text-[11px] text-fg-secondary">
                            <Folder className="size-3" aria-hidden="true" />
                            {row.folder_name}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      {row.published ? (
                        row.is_enabled === false ? (
                          <Badge variant="secondary">Disabled</Badge>
                        ) : row.schedule_enabled ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="inline-flex">
                                  <Badge
                                    variant="outline"
                                    style={{
                                      borderColor: "var(--tone-running-border)",
                                      backgroundColor: "var(--tone-running-bg)",
                                      color: "var(--tone-running-text)",
                                    }}
                                    className="gap-1"
                                  >
                                    <CalendarClock className="size-3" aria-hidden="true" />
                                    Scheduled
                                  </Badge>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {nextRunTitle(row)}
                                {schedulerPaused ? " · Scheduler paused for maintenance" : ""}
                              </TooltipContent>
                            </Tooltip>
                            {schedulerPaused ? (
                              <span
                                data-testid="task-schedule-paused"
                                title="Scheduler paused for maintenance"
                                className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                              >
                                Paused
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <Badge variant="secondary">Off</Badge>
                        )
                      ) : (
                        <span className="text-xs text-fg-muted">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {row.latest_run ? (
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-nowrap items-center gap-2 whitespace-nowrap">
                            <StatusTag status={row.latest_run.status} />
                            <Link
                              href={`/runs/${row.latest_run.id}`}
                              className="whitespace-nowrap font-mono text-xs tabular-nums text-primary hover:underline"
                            >
                              {row.latest_run.id}
                            </Link>
                          </div>
                          <span className="whitespace-nowrap text-[11px] tabular-nums text-fg-muted">
                            {formatRelativeTime(row.latest_run.created_at, now)}
                          </span>
                        </div>
                      ) : (
                        <span className="text-xs text-fg-muted">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <span className="font-mono text-sm tabular-nums text-fg-secondary">
                        ×{row.concurrency}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-block cursor-default whitespace-nowrap text-xs tabular-nums text-fg-secondary">
                            {formatRelativeTime(row.updated_at, now)}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>{formatInMacau(row.updated_at)}</TooltipContent>
                      </Tooltip>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1.5">
                        {hasTaskPermission(row.permissions, "task.trigger") ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Button
                                  size="sm"
                                  disabled={
                                    !row.published ||
                                    row.is_enabled === false ||
                                    triggeringId === row.id
                                  }
                                  onClick={() => void openRun(row.id)}
                                >
                                  {triggeringId === row.id ? (
                                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Play className="size-3.5" aria-hidden="true" />
                                  )}
                                  Run
                                </Button>
                              </span>
                            </TooltipTrigger>
                            {row.is_enabled === false ? (
                              <TooltipContent>Task is disabled.</TooltipContent>
                            ) : row.published ? null : (
                              <TooltipContent>
                                Not published yet. You can only edit, debug, and dry-run it.
                              </TooltipContent>
                            )}
                          </Tooltip>
                        ) : null}
                        {hasTaskPermission(row.permissions, "task.edit") ? (
                          <Button variant="outline" size="sm" asChild>
                            <Link href={`/tasks/${row.id}?tab=design`}>
                              <PencilRuler className="size-3.5" aria-hidden="true" />
                              Design
                            </Link>
                          </Button>
                        ) : null}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              aria-label={`More actions for ${row.name}`}
                            >
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onSelect={() => router.push(`/tasks/${row.id}?tab=runs`)}
                            >
                              <History className="size-4" aria-hidden="true" />
                              History
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onSelect={() => router.push(`/tasks/${row.id}#settings`)}
                            >
                              <Settings className="size-4" aria-hidden="true" />
                              Settings
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => void exportTask(row)}>
                              <Download className="size-4" aria-hidden="true" />
                              Export JSON
                            </DropdownMenuItem>
                            {canCreateTask ? (
                              <DropdownMenuItem onSelect={() => setCloneTask(row)}>
                                <Copy className="size-4" aria-hidden="true" />
                                Clone
                              </DropdownMenuItem>
                            ) : null}
                            {hasTaskPermission(row.permissions, "task.manage_access") ? (
                              <DropdownMenuItem onSelect={() => setAccessTask(row)}>
                                <KeyRound className="size-4" aria-hidden="true" />
                                Access
                              </DropdownMenuItem>
                            ) : null}
                            {hasTaskPermission(row.permissions, "task.edit") ? (
                              admin ? (
                                <DropdownMenuSub>
                                  <DropdownMenuSubTrigger>
                                    <Folder className="size-4" aria-hidden="true" />
                                    Move to folder
                                  </DropdownMenuSubTrigger>
                                  <DropdownMenuSubContent>
                                    <DropdownMenuLabel>Folders</DropdownMenuLabel>
                                    <DropdownMenuItem
                                      disabled={movingId === row.id}
                                      onSelect={() => void moveToFolder(row, null)}
                                    >
                                      No folder
                                    </DropdownMenuItem>
                                    {folders.map((folder) => (
                                      <DropdownMenuItem
                                        key={folder.id}
                                        disabled={movingId === row.id}
                                        onSelect={() => void moveToFolder(row, folder.id)}
                                      >
                                        {folder.name}
                                      </DropdownMenuItem>
                                    ))}
                                  </DropdownMenuSubContent>
                                </DropdownMenuSub>
                              ) : taskMoveFolderTargets(folders, row.folder_id, false).length ===
                                0 ? (
                                <DropdownMenuItem disabled>
                                  <Folder className="size-4" aria-hidden="true" />
                                  <span className="flex flex-col text-left">
                                    <span>Move to folder</span>
                                    <span className="text-[10px] text-fg-muted">
                                      No other writable folders available
                                    </span>
                                  </span>
                                </DropdownMenuItem>
                              ) : (
                                <DropdownMenuSub>
                                  <DropdownMenuSubTrigger>
                                    <Folder className="size-4" aria-hidden="true" />
                                    Move to folder
                                  </DropdownMenuSubTrigger>
                                  <DropdownMenuSubContent>
                                    <DropdownMenuLabel>Folders</DropdownMenuLabel>
                                    {taskMoveFolderTargets(folders, row.folder_id, false).map(
                                      (folder) => (
                                        <DropdownMenuItem
                                          key={folder.id}
                                          disabled={movingId === row.id}
                                          onSelect={() => void moveToFolder(row, folder.id)}
                                        >
                                          {folder.name}
                                        </DropdownMenuItem>
                                      ),
                                    )}
                                  </DropdownMenuSubContent>
                                </DropdownMenuSub>
                              )
                            ) : null}
                            {hasTaskPermission(row.permissions, "task.delete") ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() => {
                                    modal.confirm({
                                      title: `Delete ${row.name}?`,
                                      content:
                                        "The task definition is removed. This cannot be undone.",
                                      okText: "Delete task",
                                      cancelText: "Cancel",
                                      okButtonProps: { danger: true },
                                      onOk: () => removeTask(row),
                                    });
                                  }}
                                >
                                  <Trash2 className="size-4" aria-hidden="true" />
                                  Delete task
                                </DropdownMenuItem>
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
            {!loading && rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6}>
                  <div className="flex flex-col items-center gap-1 py-12 text-center">
                    <EmptyHint title={emptyTitle} hint={emptyHint} />
                  </div>
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>

      {triggerModal}

      {importOpen ? (
        <ImportTaskDialog
          open
          onOpenChange={(open) => {
            if (!open) setImportOpen(false);
          }}
          folders={folders}
          admin={admin}
          onImported={(taskId) => {
            setImportOpen(false);
            navigateToNewTask(taskId);
          }}
        />
      ) : null}

      {cloneTask ? (
        <CloneTaskDialog
          open
          task={cloneTask}
          source={cloneTask.published ? "active" : "draft"}
          folders={folders}
          admin={admin}
          onOpenChange={(open) => {
            if (!open) setCloneTask(null);
          }}
          onCloned={(taskId) => {
            setCloneTask(null);
            navigateToNewTask(taskId);
          }}
        />
      ) : null}

      {accessTask ? (
        <TaskAccessDialog
          dagId={accessTask.id}
          open
          onOpenChange={(open) => {
            if (!open) setAccessTask(null);
          }}
          onSaved={() => void load()}
        />
      ) : null}

      <Dialog open={createOpen} onOpenChange={(open) => (!creating ? setCreateOpen(open) : null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>
              Create a task, then add nodes in Design and publish a version.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void createTask();
            }}
          >
            <DialogBody className="flex flex-col gap-4">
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
            </DialogBody>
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
    </>
  );
}

function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") {
    if (detail === "empty graph cannot be published" || detail === "empty graph") {
      return "An empty graph cannot be published";
    }
    if (detail === "version is archived") return "This version is archived and cannot be selected";
    if (detail === "version not found") return "Version not found";
    return detail;
  }
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown; holder?: { run_id?: unknown; status?: unknown } };
    const holder = record.holder;
    if (holder && typeof holder.run_id === "number") {
      const held = typeof holder.status === "string" ? ` (${holder.status})` : "";
      return `Concurrency limit reached. Run ${holder.run_id}${held} is still active, so this trigger was rejected.`;
    }
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
