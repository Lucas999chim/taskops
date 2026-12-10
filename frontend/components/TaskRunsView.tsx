"use client";

import { Clock3, Loader2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { TimestampCell } from "@/components/TimestampCell";
import { FilterBar, FilterSelect, TaskSelect, TimeRangeField } from "@/components/RunFilterControls";
import { ListPager } from "@/components/ListPager";
import { StatusTag } from "@/components/StatusTag";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  RUN_STATUS_OPTIONS,
  activeRunFilterCount,
  buildRunQuery,
  defaultRunFilters,
  filtersFromParams,
  runRangeError,
  type RunFilters,
  type TimeRange,
  type TriggerFilter,
} from "@/lib/runFilters";
import {
  formatDurationMs,
  kindLabel,
  parseRunTime,
  queueDelayLabel,
  queueDelayTooltip,
  readDisplayKind,
  triggerLabel,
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
  scheduled: boolean;
  scheduled_for: string | null;
  queue_delay_ms: number | null;
  nodes_total: number;
  nodes_succeeded: number;
  nodes_failed: number;
  nodes_running: number;
};

const KIND_OPTIONS: { label: string; value: ListKind }[] = [
  { label: "Formal", value: "formal" },
  { label: "Debug", value: "debug" },
  { label: "Dry run", value: "dry" },
];

const TRIGGER_OPTIONS = [
  { label: "All triggers", value: "" },
  { label: "Scheduled", value: "scheduled" },
  { label: "Manual", value: "manual" },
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

export function TaskRunsView({ tasks }: { tasks: { id: number; name: string }[] }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [runs, setRuns] = useState<RunRow[]>([]);
  // Dashboard links arrive pre-filtered: /runs?status=failed&started_from=…
  const [filters, setFilters] = useState<RunFilters>(() => filtersFromParams(searchParams));
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const requestSeq = useRef(0);
  const rangeError = runRangeError(filters);

  const load = useCallback(
    async (silent = false) => {
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      if (runRangeError(filters)) {
        setLoading(false);
        return;
      }
      if (!silent) setLoading(true);
      setError(null);
      if (runRangeError(filters) !== null) {
        setRuns([]);
        setTotal(0);
        if (!silent) setLoading(false);
        return;
      }
      try {
        const query = buildRunQuery(filters, Date.now());
        const response = await apiFetch(pagePath(`/runs?${query}`, page));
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
    [filters, page],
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

  const activeCount = activeRunFilterCount(filters);

  function update(patch: Partial<RunFilters>) {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  }

  const emptyTitle = error
    ? "Runs could not be loaded"
    : total > 0
      ? "No runs match these filters"
      : EMPTY_COPY[filters.kind].title;
  const emptyHint = error
    ? "Use Retry above to load the list again."
    : total > 0
      ? "Clear one of the structured filters to see more runs."
      : EMPTY_COPY[filters.kind].hint;

  return (
    <>
      <FilterBar
        activeCount={activeCount}
        onReset={() => {
          setFilters(defaultRunFilters());
          setPage(1);
        }}
        actions={
          <>
            <span
              data-testid="runs-loading"
              aria-live="polite"
              className="inline-flex h-8 w-7 items-center justify-center text-fg-muted"
            >
              {loading ? <Loader2 className="size-3.5 animate-spin" aria-label="Loading runs" /> : null}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={autoRefresh}
              aria-label="Auto-refresh active runs"
              aria-hidden={!hasActive}
              tabIndex={hasActive ? undefined : -1}
              disabled={!hasActive}
              onClick={() => setAutoRefresh((value) => !value)}
              className={cn(
                "inline-flex h-8 items-center gap-2 rounded-md border border-border bg-surface px-2.5 text-xs text-fg-secondary shadow-sm outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60",
                !hasActive && "invisible",
              )}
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
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-8 px-0"
              aria-label="Refresh"
              title="Refresh"
              onClick={() => void load()}
            >
              <RefreshCw className={cn("size-4", loading && "animate-spin")} aria-hidden="true" />
            </Button>
          </>
        }
      >
        <div
          role="group"
          aria-label="Run kind"
          className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface-2/70 p-0.5"
        >
          {KIND_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={filters.kind === option.value}
              onClick={() => update({ kind: option.value })}
              className={cn(
                "rounded-[6px] px-2.5 py-1 text-xs font-medium outline-none transition-[color,background-color,box-shadow] duration-150 ease-[var(--ease-precision)] focus-visible:ring-2 focus-visible:ring-ring/60",
                filters.kind === option.value
                  ? "bg-surface text-foreground shadow-sm"
                  : "text-fg-muted hover:text-fg-secondary",
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        <TaskSelect
          tasks={tasks}
          value={filters.dagId}
          onChange={(dagId) => update({ dagId })}
        />
        <FilterSelect
          label="Status filter"
          value={filters.status}
          options={RUN_STATUS_OPTIONS}
          onChange={(status) => update({ status })}
        />
        <FilterSelect
          label="Trigger filter"
          value={filters.trigger}
          options={TRIGGER_OPTIONS}
          onChange={(trigger) => update({ trigger: trigger as TriggerFilter })}
        />
        <TimeRangeField
          value={filters.range}
          from={filters.from}
          to={filters.to}
          error={rangeError}
          onChange={(range: TimeRange) => update({ range })}
          onFromChange={(from) => update({ range: "custom", from })}
          onToChange={(to) => update({ range: "custom", to })}
        />
      </FilterBar>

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

      <div
        className="relative overflow-x-auto rounded-xl border border-border bg-card shadow-sm"
        aria-busy={loading}
      >
        <Table className="min-w-[1180px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-[112px]">Status</TableHead>
              <TableHead className="w-[156px]">Run</TableHead>
              <TableHead>Task</TableHead>
              <TableHead className="w-[132px]">Nodes</TableHead>
              <TableHead className="w-[108px] text-right">Duration</TableHead>
              <TableHead className="w-[132px]">Scheduled</TableHead>
              <TableHead className="w-[168px]">Started</TableHead>
              <TableHead className="w-[126px]">Finished</TableHead>
              <TableHead className="w-[160px]">Trigger</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && runs.length === 0
              ? Array.from({ length: 5 }).map((_value, index) => (
                  <TableRow key={`skeleton-${index}`} className="hover:bg-transparent">
                    <TableCell><Skeleton className="h-5 w-20 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-48" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-16" /></TableCell>
                    <TableCell><Skeleton className="ml-auto h-4 w-14" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                  </TableRow>
                ))
              : runs.map((row) => {
                  const duration = durationMs(row, now);
                  const delay = queueDelayLabel(row.queue_delay_ms);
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
                      <TableCell>
                        <NodeProgress row={row} />
                      </TableCell>
                      <TableCell className="text-right">
                        <span className="font-mono text-sm tabular-nums text-fg-secondary">
                          {formatDurationMs(duration)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <TimestampCell value={row.scheduled_for} now={now} />
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <TimestampCell value={row.started_at} now={now} />
                          {delay ? (
                            <span
                              title={queueDelayTooltip(delay, row.scheduled_for)}
                              className="inline-flex items-center rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0.5 font-mono text-[10px] font-medium tabular-nums text-amber-700 dark:text-amber-400"
                            >
                              {delay}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <TimestampCell value={row.finished_at} now={now} />
                      </TableCell>
                      <TableCell>
                        <span className="inline-flex items-center gap-1 text-xs text-fg-secondary">
                          {row.scheduled ? (
                            <Clock3 className="size-3.5 text-fg-muted" aria-hidden="true" />
                          ) : null}
                          <span className="line-clamp-1">
                            {triggerLabel(row)}
                            {row.triggered_by && !row.scheduled ? ` · ${row.triggered_by}` : ""}
                          </span>
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
            {!loading && runs.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={9}>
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
    scheduled_for: typeof row.scheduled_for === "string" ? row.scheduled_for : null,
    queue_delay_ms:
      typeof row.queue_delay_ms === "number" && Number.isFinite(row.queue_delay_ms)
        ? row.queue_delay_ms
        : null,
    nodes_total: numberOrZero(row.nodes_total),
    nodes_succeeded: numberOrZero(row.nodes_succeeded),
    nodes_failed: numberOrZero(row.nodes_failed),
    nodes_running: numberOrZero(row.nodes_running),
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
  };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function NodeProgress({ row }: { row: RunRow }) {
  if (row.nodes_total === 0) {
    return <span className="font-mono text-xs tabular-nums text-fg-muted">—</span>;
  }
  if (row.nodes_failed > 0) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1 font-mono text-xs tabular-nums text-destructive">
        {row.nodes_succeeded} ok · {row.nodes_failed} fail
        {row.nodes_running > 0 ? (
          <span className="text-amber-700 dark:text-amber-400">
            · {row.nodes_running} running
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1 font-mono text-xs tabular-nums text-fg-secondary">
      {row.nodes_succeeded}/{row.nodes_total}
      {row.nodes_running > 0 ? (
        <span className="text-amber-700 dark:text-amber-400">
          · {row.nodes_running} running
        </span>
      ) : null}
    </span>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
