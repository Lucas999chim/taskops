"use client";

import {
  CalendarClock,
  History,
  Loader2,
  MoreHorizontal,
  PencilRuler,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { App } from "@/components/ui/kit";

import { EmptyHint } from "@/components/EmptyHint";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { useSession } from "@/components/SessionGate";
import { TaskDescriptionText } from "@/components/TaskDescriptionText";
import { useTriggerRun } from "@/components/TriggerRunModal";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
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
import { canConfigure, canTrigger } from "@/lib/session";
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
  published: boolean;
  schedule_enabled?: boolean;
  schedule_timezone?: string | null;
  schedule_next_run_at?: string | null;
  updated_at: string | null;
  description: string | null;
  latest_run: RunSummary | null;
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
  const { message } = App.useApp();
  const router = useRouter();
  const { me } = useSession();
  const allowTrigger = me ? canTrigger(me.role) : false;
  const allowConfigure = me ? canConfigure(me.role) : false;
  const [keyword, setKeyword] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createConcurrency, setCreateConcurrency] = useState(1);
  const [creating, setCreating] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/dags");
      const body: unknown = await response.json().catch(() => null);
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
    setCreating(true);
    try {
      const response = await apiFetch("/dags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          concurrency: createConcurrency,
          description: createDescription.trim() || null,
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
      if (createdId === null) {
        message.success("Task created");
        await load();
        return;
      }
      message.success("Task created");
      router.push(`/tasks/${createdId}/design`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCreating(false);
    }
  }

  const needle = keyword.trim().toLowerCase();
  const rows = useMemo(
    () =>
      tasks.filter(
        (task) =>
          matchesQuickFilter(task, quickFilter) &&
          (needle === "" ||
            task.name.toLowerCase().includes(needle) ||
            String(task.id).includes(needle)),
      ),
    [needle, quickFilter, tasks],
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
          allowConfigure ? (
            <Button
              onClick={() => {
                setCreateName("");
                setCreateDescription("");
                setCreateConcurrency(1);
                setCreateOpen(true);
              }}
            >
              <Plus className="size-4" aria-hidden="true" />
              New task
            </Button>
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
              <TableHead className="w-[188px]">Latest run</TableHead>
              <TableHead className="w-[112px] text-right">Concurrency</TableHead>
              <TableHead className="w-[128px]">Updated</TableHead>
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
                      if (target.closest("a, button")) return;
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
                        {row.published ? null : (
                          <Badge variant="outline" className="text-[11px]">Unpublished</Badge>
                        )}
                      </div>
                      {row.description ? (
                        <div className="mt-0.5 line-clamp-1 max-w-[30rem] text-xs text-fg-muted">
                          <TaskDescriptionText text={row.description} />
                        </div>
                      ) : null}
                      <div className="mt-0.5 font-mono text-[11px] tabular-nums text-fg-muted">
                        task #{row.id}
                      </div>
                    </TableCell>
                    <TableCell>
                      {row.published ? (
                        row.schedule_enabled ? (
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
                            <TooltipContent>{nextRunTitle(row)}</TooltipContent>
                          </Tooltip>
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
                          <div className="flex items-center gap-2">
                            <StatusTag status={row.latest_run.status} />
                            <Link
                              href={`/runs/${row.latest_run.id}`}
                              className="font-mono text-xs tabular-nums text-primary hover:underline"
                            >
                              #{row.latest_run.id}
                            </Link>
                          </div>
                          <span className="text-[11px] tabular-nums text-fg-muted">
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
                          <span className="cursor-default text-xs tabular-nums text-fg-secondary">
                            {formatRelativeTime(row.updated_at, now)}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>{formatInMacau(row.updated_at)}</TooltipContent>
                      </Tooltip>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1.5">
                        {allowTrigger ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Button
                                  size="sm"
                                  disabled={!row.published || triggeringId === row.id}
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
                            {row.published ? null : (
                              <TooltipContent>
                                Not published yet. You can only edit, debug, and dry-run it.
                              </TooltipContent>
                            )}
                          </Tooltip>
                        ) : null}
                        {allowConfigure ? (
                          <Button variant="outline" size="sm" asChild>
                            <Link href={`/tasks/${row.id}/design`}>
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

      <Dialog open={createOpen} onOpenChange={(open) => (!creating ? setCreateOpen(open) : null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>
              Create a workflow, then add steps in Design and publish a version.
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
              <Button type="submit" disabled={creating}>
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
