"use client";

import { Clock3, Loader2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { TimestampCell } from "@/components/TimestampCell";
import { TimeRangeField } from "@/components/RunFilterControls";
import { ListPager } from "@/components/ListPager";
import { StatusTag } from "@/components/StatusTag";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FacetedFilterBar,
  STATUS_DOT,
  optionCounts,
  type FacetField,
} from "@/components/ui/FacetedFilterBar";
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
import { readManualMarks, type ManualMarks } from "@/lib/markSuccessDisplay";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import {
  RUN_STATUS_OPTIONS,
  TRIGGER_OPTIONS,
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
  parseRunTime,
  queueDelayLabel,
  queueDelayTooltip,
  readDisplayKind,
  triggerLabel,
  type DisplayKind,
} from "@/lib/runDisplay";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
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
  nodes_skipped: number;
  manual_marks: ManualMarks | null;
};

const EMPTY_COPY = {
  title: "No runs yet",
  hint: "Publish a task, then use Run on the task list. Scheduled runs are listed here too.",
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

type CachedRunsPage = { items: RunRow[]; total: number };

function runsCacheKey(filters: RunFilters, page: number): string {
  const stable = new URLSearchParams();
  for (const dagId of filters.dagIds) stable.append("dag_id", dagId);
  for (const status of filters.statuses) stable.append("status", status);
  if (filters.kind) stable.set("kind", filters.kind);
  for (const trigger of filters.triggers) stable.append("trigger", trigger);
  if (filters.range === "custom") {
    stable.set("started_from", filters.from);
    stable.set("started_to", filters.to);
  } else {
    stable.set("range", filters.range);
  }
  return `runs:p=${page}&${stable.toString()}`;
}

export function TaskRunsView({ tasks }: { tasks: { id: number; name: string }[] }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  // Dashboard links arrive pre-filtered: /runs?status=failed&started_from=…
  const [filters, setFilters] = useState<RunFilters>(() => ({
    ...filtersFromParams(searchParams),
    kind: "formal",
  }));
  const [page, setPage] = useState(1);
  const initialCacheKey = runsCacheKey(filters, page);
  const [runs, setRuns] = useState<RunRow[]>(
    () => getQueryCache<CachedRunsPage>(initialCacheKey)?.items ?? [],
  );
  const [total, setTotal] = useState(
    () => getQueryCache<CachedRunsPage>(initialCacheKey)?.total ?? 0,
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<CachedRunsPage>(initialCacheKey) === undefined,
  );
  const [hasLoaded, setHasLoaded] = useState(
    () => getQueryCache<CachedRunsPage>(initialCacheKey) !== undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [baselineTotal, setBaselineTotal] = useState<number | null>(null);
  const delayedLoading = useDelayedFlag(loading, 150);
  const initialSkeleton = !hasLoaded && delayedLoading;
  const refreshBar = hasLoaded && delayedLoading;
  const rangeError = runRangeError(filters);

  const load = useCallback(
    async (silent = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const epoch = getQueryCacheEpoch();
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      const cacheKey = runsCacheKey(filters, page);
      if (runRangeError(filters)) {
        setRuns([]);
        setTotal(0);
        setError(null);
        setLoading(false);
        return;
      }
      if (!silent) setLoading(true);
      setError(null);
      try {
        const query = buildRunQuery(filters, Date.now());
        const response = await apiFetch(pagePath(`/runs?${query}`, page), {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (seq !== requestSeq.current) return;
        if (!response.ok) {
          invalidateQueryCacheForStatus(cacheKey, response.status);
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
        setQueryCache(cacheKey, { items: parsed.items, total: parsed.meta.total }, { epoch });
        if (activeRunFilterCount(filters) === 0) setBaselineTotal(parsed.meta.total);
        setRuns(parsed.items);
        setTotal(parsed.meta.total);
        setNow(Date.now());
      } catch (cause: unknown) {
        if (seq !== requestSeq.current) return;
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setRuns([]);
        setTotal(0);
        setError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
          setHasLoaded(true);
        }
      }
    },
    [filters, page],
  );

  useEffect(() => {
    // Fetch immediately; the delayed loading flag keeps fast responses skeleton-free.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  useEffect(() => {
    return () => {
      requestSeq.current += 1;
      abortRef.current?.abort();
    };
  }, []);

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

  const filtersActive = activeCount > 0;
  const emptyTitle = error
    ? "Runs could not be loaded"
    : filtersActive
      ? "No runs match these filters"
      : EMPTY_COPY.title;
  const emptyHint = error
    ? "Use Retry above to load the list again."
    : filtersActive
      ? "Clear or adjust the filters to see more runs."
      : EMPTY_COPY.hint;

  const taskCounts = optionCounts(runs, (run) => String(run.dag_id));
  const statusCounts = optionCounts(runs, (run) => run.status);
  const triggerCounts = optionCounts(runs, (run) => (run.scheduled ? "scheduled" : "manual"));
  const fields: FacetField[] = [
    {
      key: "task",
      label: "Task",
      ariaLabel: "Task filter",
      options: tasks.map((task) => ({
        value: String(task.id),
        label: task.name,
        count: taskCounts.get(String(task.id)) ?? 0,
      })),
      selected: filters.dagIds,
      onChange: (dagIds) => update({ dagIds }),
    },
    {
      key: "status",
      label: "Status",
      ariaLabel: "Status filter",
      options: RUN_STATUS_OPTIONS.map((option) => ({
        value: option.value,
        label: option.label,
        dot: STATUS_DOT[option.value],
        count: statusCounts.get(option.value) ?? 0,
      })),
      selected: filters.statuses,
      onChange: (statuses) => update({ statuses }),
    },
    {
      key: "trigger",
      label: "Trigger",
      ariaLabel: "Trigger filter",
      options: TRIGGER_OPTIONS.map((option) => ({
        value: option.value,
        label: option.label,
        dot: STATUS_DOT[option.value],
        count: triggerCounts.get(option.value) ?? 0,
      })),
      selected: filters.triggers,
      onChange: (triggers) => update({ triggers: triggers as TriggerFilter[] }),
    },
  ];

  return (
    <>
      <FacetedFilterBar
        testId="filter-bar"
        fields={fields}
        shown={total}
        total={baselineTotal ?? total}
        onReset={() => {
          setFilters(defaultRunFilters());
          setPage(1);
        }}
        resetDisabled={activeCount === 0 && !rangeError}
        controls={
          <TimeRangeField
            value={filters.range}
            from={filters.from}
            to={filters.to}
            error={rangeError}
            onChange={(range: TimeRange) => update({ range })}
            onFromChange={(from) => update({ range: "custom", from })}
            onToChange={(to) => update({ range: "custom", to })}
          />
        }
        actions={
          <>
            <span
              data-testid="runs-loading"
              aria-live="polite"
              className="inline-flex h-8 w-7 items-center justify-center text-fg-muted"
            >
              {delayedLoading ? <Loader2 className="size-3.5 animate-spin" aria-label="Loading runs" /> : null}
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
              <RefreshCw className={cn("size-4", delayedLoading && "animate-spin")} aria-hidden="true" />
            </Button>
          </>
        }
      />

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
        className="relative rounded-xl border border-border bg-card shadow-sm"
        aria-busy={loading}
        data-testid="task-runs-table-card"
      >
        <div className="relative overflow-hidden rounded-t-xl">
          <Table className="min-w-[1214px] table-fixed">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-[176px] px-2">Status</TableHead>
                <TableHead className="w-[98px] px-2">Run</TableHead>
                <TableHead className="w-[76px] px-2">Task</TableHead>
                <TableHead className="w-[206px] px-2">Nodes</TableHead>
                <TableHead className="w-[58px] px-2 text-right">Duration</TableHead>
                <TableHead className="w-[154px] px-2">Scheduled</TableHead>
                <TableHead className="w-[194px] px-2">Started</TableHead>
                <TableHead className="w-[154px] px-2">Finished</TableHead>
                <TableHead className="w-[98px] px-2">Trigger</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {initialSkeleton
                ? Array.from({ length: 5 }).map((_value, index) => (
                    <TableRow
                      key={`skeleton-${index}`}
                      data-testid="task-runs-skeleton-row"
                      aria-hidden="true"
                      className="hover:bg-transparent"
                    >
                      <TableCell className="px-3"><Skeleton className="h-5 w-20 rounded-full" /></TableCell>
                      <TableCell className="px-2.5"><Skeleton className="h-4 w-12" /></TableCell>
                      <TableCell className="px-2.5"><Skeleton className="h-4 w-20" /></TableCell>
                      <TableCell className="px-2"><Skeleton className="h-4 w-12" /></TableCell>
                      <TableCell className="px-2.5"><Skeleton className="ml-auto h-4 w-14" /></TableCell>
                      <TableCell className="px-2"><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell className="px-2"><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell className="px-2"><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell className="px-2.5"><Skeleton className="h-4 w-16" /></TableCell>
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
                        <TableCell className="px-2">
                          <StatusTag status={row.status} manual={row.manual_marks} />
                        </TableCell>
                        <TableCell className="px-2">
                          <div className="flex flex-nowrap items-center gap-1.5 whitespace-nowrap">
                            <Link
                              href={`/runs/${row.id}`}
                              className="font-mono text-sm font-medium tabular-nums text-primary hover:underline"
                            >
                              {row.id}
                            </Link>
                            <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
                              v{row.version}
                            </Badge>
                          </div>
                        </TableCell>
                        <TableCell className="max-w-[76px] px-2">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Link
                                href={`/tasks/${row.dag_id}?tab=runs`}
                                className="block w-full truncate text-sm font-medium text-foreground hover:text-primary hover:underline"
                              >
                                {row.dag_name}
                              </Link>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-sm break-words">
                              {row.dag_name}
                            </TooltipContent>
                          </Tooltip>
                        </TableCell>
                        <TableCell className="max-w-[206px] overflow-hidden px-2">
                          <NodeProgress row={row} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap px-2 text-right">
                          <span className="font-mono text-sm tabular-nums text-fg-secondary">
                            {formatDurationMs(duration)}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap px-2">
                          <TimestampCell value={row.scheduled_for} now={now} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap px-2">
                          <div className="flex flex-nowrap items-center gap-1.5 whitespace-nowrap">
                            <TimestampCell value={row.started_at} now={now} />
                            {delay ? (
                              <span
                                title={queueDelayTooltip(delay, row.scheduled_for)}
                                className="inline-flex shrink-0 items-center rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0.5 font-mono text-[10px] font-medium tabular-nums text-amber-700 dark:text-amber-400"
                              >
                                {delay}
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap px-2">
                          <TimestampCell value={row.finished_at} now={now} />
                        </TableCell>
                        <TableCell className="max-w-[98px] px-2">
                          <span className="flex min-w-0 items-center gap-1 text-xs text-fg-secondary">
                            {row.scheduled ? (
                              <Clock3 className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                            ) : null}
                            <span className="min-w-0 truncate">
                              {triggerLabel(row)}
                              {row.triggered_by && !row.scheduled ? ` · ${row.triggered_by}` : ""}
                            </span>
                          </span>
                        </TableCell>
                      </TableRow>
                    );
                  })}
              {hasLoaded && runs.length === 0 && !rangeError ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={9}>
                    <div className="flex flex-col items-center gap-1 py-12 text-center">
                      <EmptyHint
                        title={emptyTitle}
                        hint={emptyHint}
                        action={
                          filtersActive ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setFilters(defaultRunFilters());
                                setPage(1);
                              }}
                            >
                              Clear filters
                            </Button>
                          ) : undefined
                        }
                      />
                    </div>
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
          {refreshBar ? (
            <div
              role="progressbar"
              aria-label="Loading runs"
              data-testid="task-runs-loading-bar"
              className="pointer-events-none absolute inset-x-0 top-10 z-10 h-0.5 overflow-hidden bg-primary/15"
            >
              <span className="block h-full w-1/3 animate-pulse rounded-full bg-primary" />
            </div>
          ) : null}
        </div>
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
    nodes_skipped: numberOrZero(row.nodes_skipped),
    manual_marks: readManualMarks(row.manual_marks),
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
  };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nodeProgressText(row: RunRow): string {
  const parts: string[] = [];
  if (row.nodes_failed > 0) {
    parts.push(`${row.nodes_succeeded} ok · ${row.nodes_failed} fail`);
  } else {
    parts.push(`${row.nodes_succeeded}/${row.nodes_total}`);
  }
  if (row.nodes_skipped > 0) parts.push(`· ${row.nodes_skipped} skipped`);
  if (row.nodes_running > 0) parts.push(`· ${row.nodes_running} running`);
  return parts.join(" ");
}

function NodeProgress({ row }: { row: RunRow }) {
  if (row.nodes_total === 0) {
    return <span className="font-mono text-xs tabular-nums text-fg-muted">—</span>;
  }
  const summary = nodeProgressText(row);
  if (row.nodes_failed > 0) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            data-testid="node-progress"
            title={summary}
            className="block w-full max-w-full truncate font-mono text-xs tabular-nums text-destructive"
          >
            <span>
              {`${row.nodes_succeeded} ok · ${row.nodes_failed} fail`}
            </span>
            {row.nodes_skipped > 0 ? (
              <span className="ml-1 text-[var(--tone-skipped-text)]">
                {`· ${row.nodes_skipped} skipped`}
              </span>
            ) : null}
            {row.nodes_running > 0 ? (
              <span className="ml-1 text-amber-700 dark:text-amber-400">
                {`· ${row.nodes_running} running`}
              </span>
            ) : null}
          </span>
        </TooltipTrigger>
        <TooltipContent>{summary}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-testid="node-progress"
          title={summary}
          className="block w-full max-w-full truncate font-mono text-xs tabular-nums text-fg-secondary"
        >
          <span>
            {`${row.nodes_succeeded}/${row.nodes_total}`}
          </span>
          {row.nodes_skipped > 0 ? (
            <span className="ml-1 text-[var(--tone-skipped-text)]">
              {`· ${row.nodes_skipped} skipped`}
            </span>
          ) : null}
          {row.nodes_running > 0 ? (
            <span className="ml-1 text-amber-700 dark:text-amber-400">
              {`· ${row.nodes_running} running`}
            </span>
          ) : null}
        </span>
      </TooltipTrigger>
      <TooltipContent>{summary}</TooltipContent>
    </Tooltip>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
