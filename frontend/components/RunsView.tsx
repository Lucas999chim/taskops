"use client";

import { Clock3, RefreshCw, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  formatDurationMs,
  formatInMacau,
  formatRelativeTime,
  kindLabel,
  parseRunTime,
  readDisplayKind,
  type DisplayKind,
  type ListKind,
} from "@/lib/runDisplay";
import { cn } from "@/lib/utils";

type RunRow = {
  id: number;
  dag_id: number;
  dag_name: string;
  status: string;
  kind: DisplayKind;
  version: number;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  scheduled?: boolean;
};

type StatusFilter = "all" | "running" | "failed" | "succeeded";

const KIND_OPTIONS: { label: string; value: ListKind }[] = [
  { label: "Runs", value: "formal" },
  { label: "Debug", value: "debug" },
  { label: "Dry run", value: "dry" },
];

const STATUS_FILTERS: { label: string; value: StatusFilter }[] = [
  { label: "All", value: "all" },
  { label: "Running", value: "running" },
  { label: "Failed", value: "failed" },
  { label: "Succeeded", value: "succeeded" },
];

const EMPTY_COPY: Record<ListKind, { title: string; hint: string }> = {
  formal: {
    title: "No runs yet",
    hint: "Publish a task, then use Run on the task list. Scheduled runs are listed here too.",
  },
  debug: {
    title: "No debug runs yet",
    hint: "Debug and try runs from Design show up here. Try is listed with Debug.",
  },
  dry: {
    title: "No dry runs yet",
    hint: "Dry runs from Design show up here. A dry run does not execute operators.",
  },
};

const RUNNING_STATUSES = new Set(["running", "queued"]);

function durationMs(row: RunRow, now: number): number | null {
  const start = parseRunTime(row.started_at);
  if (!start) return null;
  const end =
    parseRunTime(row.finished_at) ?? (RUNNING_STATUSES.has(row.status) ? new Date(now) : null);
  if (!end) return null;
  return Math.max(0, end.getTime() - start.getTime());
}

function statusMatches(status: string, filter: StatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "succeeded") return status === "success" || status === "succeeded";
  return status === filter;
}

export function RunsView() {
  const router = useRouter();
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [kind, setKind] = useState<ListKind>("formal");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [taskFilter, setTaskFilter] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const requestSeq = useRef(0);

  const load = useCallback(
    async (silent = false) => {
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const response = await apiFetch(pagePath(`/runs?kind=${kind}`, page));
        const body: unknown = await response.json().catch(() => null);
        if (seq !== requestSeq.current) return;
        if (!response.ok) {
          setRuns([]);
          setTotal(0);
          setError(explain(body, response.status));
          return;
        }
        const parsed = parsePage(body, readRun);
        if (!parsed) {
          setRuns([]);
          setTotal(0);
          setError("Run list has an unexpected format");
          return;
        }
        const target = lastPage(parsed.meta.total, parsed.meta.limit);
        if (page > target) {
          setPage(target);
          return;
        }
        setRuns(parsed.items);
        setTotal(parsed.meta.total);
        setNow(Date.now());
      } catch (cause: unknown) {
        if (seq !== requestSeq.current) return;
        setRuns([]);
        setTotal(0);
        setError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (seq === requestSeq.current && !silent) setLoading(false);
      }
    },
    [kind, page],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const hasActive = runs.some((run) => RUNNING_STATUSES.has(run.status));

  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  useEffect(() => {
    if (!autoRefresh || !hasActive) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, hasActive, load]);

  const needle = taskFilter.trim().toLowerCase();
  const rows = useMemo(
    () =>
      runs.filter(
        (run) =>
          statusMatches(run.status, statusFilter) &&
          (needle === "" ||
            run.dag_name.toLowerCase().includes(needle) ||
            String(run.id).includes(needle)),
      ),
    [needle, runs, statusFilter],
  );

  const counts = useMemo(() => {
    const base: Record<StatusFilter, number> = {
      all: runs.length,
      running: 0,
      failed: 0,
      succeeded: 0,
    };
    for (const run of runs) {
      if (run.status === "running") base.running += 1;
      if (run.status === "failed") base.failed += 1;
      if (run.status === "success" || run.status === "succeeded") base.succeeded += 1;
    }
    return base;
  }, [runs]);

  const emptyTitle = error
    ? "Runs could not be loaded"
    : runs.length > 0
      ? "No runs match these filters"
      : EMPTY_COPY[kind].title;
  const emptyHint = error
    ? "Use Retry above to load the list again."
    : runs.length > 0
      ? "Clear the status or task filter to see more runs."
      : EMPTY_COPY[kind].hint;

  return (
    <>
      <PageHeader
        title="Task Runs"
        description="Newest first. Open a row for the log and snapshot."
        extra={
          <>
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface-2/70 p-0.5">
              {KIND_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={kind === option.value}
                  onClick={() => {
                    if (option.value === kind) return;
                    setKind(option.value);
                    setPage(1);
                  }}
                  className={cn(
                    "rounded-[6px] px-2.5 py-1 text-xs font-medium outline-none transition-[color,background-color,box-shadow] duration-150 ease-[var(--ease-precision)] focus-visible:ring-2 focus-visible:ring-ring/60",
                    kind === option.value
                      ? "bg-surface text-foreground shadow-sm"
                      : "text-fg-muted hover:text-fg-secondary",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {hasActive ? (
              <button
                type="button"
                role="switch"
                aria-checked={autoRefresh}
                aria-label="Auto-refresh active runs"
                onClick={() => setAutoRefresh((value) => !value)}
                className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-surface px-3 text-xs text-fg-secondary shadow-sm outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "relative inline-flex h-4 w-7 items-center rounded-full border transition-colors duration-150",
                    autoRefresh ? "border-primary bg-primary" : "border-border bg-surface-2",
                  )}
                >
                  <span
                    className={cn(
                      "block size-3 rounded-full bg-white shadow-sm transition-transform duration-150 ease-[var(--ease-precision)]",
                      autoRefresh ? "translate-x-3" : "translate-x-0.5",
                    )}
                  />
                </span>
                Auto-refresh
              </button>
            ) : null}
            <Button variant="outline" size="sm" onClick={() => void load()}>
              <RefreshCw className={cn("size-4", loading && "animate-spin")} aria-hidden="true" />
              Refresh
            </Button>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Status filter">
          {STATUS_FILTERS.map((filter) => (
            <button
              key={filter.value}
              type="button"
              aria-pressed={statusFilter === filter.value}
              onClick={() => setStatusFilter(filter.value)}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60",
                statusFilter === filter.value
                  ? "border-foreground/15 bg-foreground text-background"
                  : "border-border bg-surface text-fg-secondary hover:bg-surface-2 hover:text-foreground",
              )}
            >
              {filter.label}
              <span
                className={cn(
                  "tabular-nums",
                  statusFilter === filter.value ? "text-background/70" : "text-fg-muted",
                )}
              >
                {counts[filter.value]}
              </span>
            </button>
          ))}
        </div>
        <div className="relative ml-auto w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
            aria-hidden="true"
          />
          <Input
            value={taskFilter}
            onChange={(event) => setTaskFilter(event.target.value)}
            placeholder="Filter by task or run ID"
            aria-label="Filter runs by task name or run ID"
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-sm text-destructive"
        >
          <span>
            <span className="font-medium">Could not load runs.</span> {error}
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
              <TableHead className="w-[132px]">Status</TableHead>
              <TableHead className="w-[164px]">Run</TableHead>
              <TableHead>Task</TableHead>
              <TableHead className="w-[120px] text-right">Duration</TableHead>
              <TableHead className="w-[136px]">Started</TableHead>
              <TableHead className="w-[160px]">Triggered by</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && runs.length === 0
              ? Array.from({ length: 5 }).map((_value, index) => (
                  <TableRow key={`skeleton-${index}`} className="hover:bg-transparent">
                    <TableCell><Skeleton className="h-5 w-20 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-48" /></TableCell>
                    <TableCell><Skeleton className="ml-auto h-4 w-14" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                  </TableRow>
                ))
              : rows.map((row) => {
                  const duration = durationMs(row, now);
                  return (
                    <TableRow
                      key={row.id}
                      onClick={(event) => {
                        const target = event.target as HTMLElement;
                        if (target.closest("a")) return;
                        router.push(`/runs/${row.id}`);
                      }}
                      className="cursor-pointer"
                    >
                      <TableCell>
                        <StatusTag status={row.status} />
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link
                            href={`/runs/${row.id}`}
                            className="font-mono text-sm font-medium tabular-nums text-primary hover:underline"
                          >
                            #{row.id}
                          </Link>
                          <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
                            v{row.version}
                          </Badge>
                          {row.scheduled ? <Badge variant="secondary">Scheduled</Badge> : null}
                          {kindLabel(row.kind) ? (
                            <Badge variant="outline">{kindLabel(row.kind)}</Badge>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Link
                          href={`/tasks/${row.dag_id}?tab=runs`}
                          className="line-clamp-1 max-w-[28rem] text-sm font-medium text-foreground hover:text-primary hover:underline"
                        >
                          {row.dag_name}
                        </Link>
                      </TableCell>
                      <TableCell className="text-right">
                        <span className="font-mono text-sm tabular-nums text-fg-secondary">
                          {formatDurationMs(duration)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex cursor-default items-center gap-1 text-xs text-fg-secondary">
                              <Clock3 className="size-3.5 text-fg-muted" aria-hidden="true" />
                              <span className="tabular-nums">{formatRelativeTime(row.started_at, now)}</span>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent>{formatInMacau(row.started_at)}</TooltipContent>
                        </Tooltip>
                      </TableCell>
                      <TableCell className="text-xs text-fg-secondary">
                        <span className="line-clamp-1">{row.triggered_by ?? "—"}</span>
                      </TableCell>
                    </TableRow>
                  );
                })}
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
        <ListPager page={page} total={total} disabled={loading} onChange={setPage} />
      </div>
    </>
  );
}

function readRun(item: unknown): RunRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.dag_id !== "number" ||
    typeof row.dag_name !== "string" ||
    typeof row.status !== "string" ||
    typeof row.version !== "number" ||
    !Number.isInteger(row.version)
  ) {
    return null;
  }
  const kind = readDisplayKind(row.kind);
  if (kind === null) return null;
  return {
    id: row.id,
    dag_id: row.dag_id,
    dag_name: row.dag_name,
    status: row.status,
    kind,
    version: row.version,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    scheduled: row.scheduled === true,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
  };
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
