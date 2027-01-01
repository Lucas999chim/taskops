"use client";

import { RefreshCw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { TimeRangeField } from "@/components/RunFilterControls";
import { useSession } from "@/components/SessionGate";
import { StatusTag } from "@/components/StatusTag";
import { TimestampCell } from "@/components/TimestampCell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FacetedFilterBar,
  STATUS_DOT,
  optionCounts,
  type FacetField,
} from "@/components/ui/FacetedFilterBar";
import { Input } from "@/components/ui/input";
import { App, Modal } from "@/components/ui/kit";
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
import { singleNodeManualMarks } from "@/lib/markSuccessDisplay";
import { knownOperatorIds, useOperatorCatalog } from "@/lib/operatorCatalog";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import {
  NODE_STATUS_OPTIONS,
  TRIGGER_OPTIONS,
  activeNodeFilterCount,
  buildNodeRunQuery,
  defaultNodeRunFilters,
  nodeFiltersFromParams,
  nodeFilterBody,
  readNodeRun,
  runRangeError,
  targetKey,
  type NodeRunFilters,
  type NodeRunRow,
  type TimeRange,
  type TriggerFilter,
} from "@/lib/runFilters";
import {
  formatDurationMs,
  kindLabel,
} from "@/lib/runDisplay";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
import { cn } from "@/lib/utils";

type Target = { run_id: number; node_id: string };

type PreviewData = {
  dry_run: boolean;
  affected_runs: number;
  selected_nodes: number;
  expanded_nodes: number;
  skipped: { run_id: number; reason: string }[];
  capped?: boolean;
};

type ClearSummary = {
  cleared_runs: number;
  cleared_nodes: number;
  skipped: { run_id: number; reason: string }[];
  capped?: boolean;
};

type PreviewState = { includeDownstream: boolean; data: PreviewData };

const BATCH_MAX = 200;

const EMPTY_COPY = {
  title: "No node runs yet",
  hint: "Trigger a task and its node attempts appear here, one row per node.",
};

type CachedNodeRunsPage = { items: NodeRunRow[]; total: number };

function nodeRunsCacheKey(filters: NodeRunFilters, page: number): string {
  const stable = new URLSearchParams();
  for (const dagId of filters.dagIds) stable.append("dag_id", dagId);
  for (const status of filters.statuses) stable.append("status", status);
  for (const operator of filters.operators) stable.append("operator", operator);
  if (filters.node.trim()) stable.set("node", filters.node.trim());
  if (filters.kind) stable.set("kind", filters.kind);
  for (const trigger of filters.triggers) stable.append("trigger", trigger);
  if (filters.range === "custom") {
    stable.set("started_from", filters.from);
    stable.set("started_to", filters.to);
  } else {
    stable.set("range", filters.range);
  }
  return `node-runs:p=${page}&${stable.toString()}`;
}

export function NodeRunsView({
  tasks,
  hasAnyTasks = true,
}: {
  tasks: { id: number; name: string }[];
  hasAnyTasks?: boolean;
}) {
  const searchParams = useSearchParams();
  const { me } = useSession();
  const canClearAny = Boolean(me?.is_global_admin || me?.can_clear_any);
  const noDagAccess = hasAnyTasks && tasks.length === 0;
  const { message } = App.useApp();
  const [filters, setFilters] = useState<NodeRunFilters>(() => ({
    ...nodeFiltersFromParams(searchParams),
    kind: "formal",
  }));
  const [nodeDraft, setNodeDraft] = useState("");
  const [page, setPage] = useState(1);
  const initialCacheKey = nodeRunsCacheKey(filters, page);
  const [rows, setRows] = useState<NodeRunRow[]>(
    () => getQueryCache<CachedNodeRunsPage>(initialCacheKey)?.items ?? [],
  );
  const [total, setTotal] = useState(
    () => getQueryCache<CachedNodeRunsPage>(initialCacheKey)?.total ?? 0,
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<CachedNodeRunsPage>(initialCacheKey) === undefined,
  );
  const [hasLoaded, setHasLoaded] = useState(
    () => getQueryCache<CachedNodeRunsPage>(initialCacheKey) !== undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState<Map<string, Target>>(() => new Map());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [baselineTotal, setBaselineTotal] = useState<number | null>(null);
  const delayedLoading = useDelayedFlag(loading, 150);
  const initialSkeleton = !hasLoaded && delayedLoading;
  const refreshBar = hasLoaded && delayedLoading;
  const operatorCatalog = useOperatorCatalog(Boolean(me));
  const operatorOptions = useMemo(() => {
    const options = [
      { value: "start", label: "Start" },
      ...[...operatorCatalog.entries]
        .sort((left, right) => left.label.localeCompare(right.label))
        .map((entry) => ({ value: entry.id, label: entry.label })),
    ];
    for (const selected of filters.operators) {
      if (!options.some((option) => option.value === selected)) {
        options.push({ value: selected, label: `${selected} (unavailable)` });
      }
    }
    return options;
  }, [filters.operators, operatorCatalog.entries]);
  const knownOperators = useMemo(
    () => knownOperatorIds(operatorCatalog.entries),
    [operatorCatalog.entries],
  );
  const catalogReady = operatorCatalog.status === "ready";
  const rangeError = runRangeError(filters);

  const load = useCallback(
    async (silent = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const epoch = getQueryCacheEpoch();
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      const cacheKey = nodeRunsCacheKey(filters, page);
      if (runRangeError(filters)) {
        setRows([]);
        setTotal(0);
        setError(null);
        setSelected(new Map());
        setSelectAllMatching(false);
        setLoading(false);
        return;
      }
      if (!silent) setLoading(true);
      setError(null);
      try {
        const query = buildNodeRunQuery(filters, Date.now());
        const response = await apiFetch(pagePath(`/node-runs?${query}`, page), {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (seq !== requestSeq.current) return;
        if (!response.ok) {
          invalidateQueryCacheForStatus(cacheKey, response.status);
          setRows([]);
          setTotal(0);
          setError(explain(body, response.status));
          return;
        }
        const parsed = parsePage(body, readNodeRun);
        if (!parsed) {
          setRows([]);
          setTotal(0);
          setError("Node list has an unexpected format");
          return;
        }
        const target = lastPage(parsed.meta.total, parsed.meta.limit);
        if (page > target) {
          setPage(target);
          return;
        }
        setQueryCache(cacheKey, { items: parsed.items, total: parsed.meta.total }, { epoch });
        if (activeNodeFilterCount(filters) === 0) setBaselineTotal(parsed.meta.total);
        setRows(parsed.items);
        setTotal(parsed.meta.total);
        setNow(Date.now());
      } catch (cause: unknown) {
        if (seq !== requestSeq.current) return;
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setRows([]);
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

  useEffect(() => {
    if (nodeDraft === filters.node) return;
    const timer = window.setTimeout(() => {
      setFilters((current) => ({ ...current, node: nodeDraft }));
      setPage(1);
      setSelected(new Map());
      setSelectAllMatching(false);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [nodeDraft, filters.node]);

  const pageTargets = useMemo(
    () => rows.map((row) => ({ run_id: row.run_id, node_id: row.node_id })),
    [rows],
  );
  const allPageSelected =
    pageTargets.length > 0 && pageTargets.every((target) => selected.has(targetKey(target)));
  const somePageSelected =
    !allPageSelected && pageTargets.some((target) => selected.has(targetKey(target)));
  const selectionCount = selectAllMatching
    ? Math.min(total, BATCH_MAX)
    : selected.size;

  function update(patch: Partial<NodeRunFilters>) {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
    setSelected(new Map());
    setSelectAllMatching(false);
  }

  function resetFilters() {
    setFilters(defaultNodeRunFilters());
    setNodeDraft("");
    setPage(1);
    setSelected(new Map());
    setSelectAllMatching(false);
  }

  function changePage(next: number) {
    setPage(next);
    setSelected(new Map());
    setSelectAllMatching(false);
  }

  function toggleRow(row: NodeRunRow) {
    const key = targetKey({ run_id: row.run_id, node_id: row.node_id });
    if (selectAllMatching) {
      setSelectAllMatching(false);
      const next = new Map<string, Target>();
      for (const target of pageTargets) {
        if (targetKey(target) !== key) next.set(targetKey(target), target);
      }
      setSelected(next);
      return;
    }
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(key)) next.delete(key);
      else next.set(key, { run_id: row.run_id, node_id: row.node_id });
      return next;
    });
  }

  function togglePage(checked: boolean) {
    if (!checked) {
      setSelected(new Map());
      setSelectAllMatching(false);
      return;
    }
    setSelectAllMatching(false);
    setSelected(new Map(pageTargets.map((target) => [targetKey(target), target])));
  }

  function clearSelection() {
    setSelected(new Map());
    setSelectAllMatching(false);
  }

  function batchBody(includeDownstream: boolean, dryRun: boolean): Record<string, unknown> {
    return {
      include_downstream: includeDownstream,
      dry_run: dryRun,
      ...(selectAllMatching
        ? { filter: nodeFilterBody(filters, Date.now()) }
        : { targets: Array.from(selected.values()) }),
    };
  }

  async function postBatch(
    includeDownstream: boolean,
    dryRun: boolean,
  ): Promise<unknown> {
    const response = await apiFetch("/node-runs/batch-clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batchBody(includeDownstream, dryRun)),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(explain(body, response.status));
    return body;
  }

  async function openPreview(includeDownstream: boolean) {
    setPreparing(true);
    try {
      const body = (await postBatch(includeDownstream, true)) as PreviewData;
      setPreview({ includeDownstream, data: body });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Preview failed");
    } finally {
      setPreparing(false);
    }
  }

  async function confirmClear() {
    if (!preview) return;
    setConfirming(true);
    try {
      const body = (await postBatch(preview.includeDownstream, false)) as ClearSummary;
      message.success(
        `Cleared ${body.cleared_nodes} node${body.cleared_nodes === 1 ? "" : "s"} across ${body.cleared_runs} run${body.cleared_runs === 1 ? "" : "s"}.`,
      );
      if (body.skipped.length > 0) {
        message.warning(
          `${body.skipped.length} run${body.skipped.length === 1 ? "" : "s"} skipped: ${body.skipped
            .map((row) => `run ${row.run_id} ${reasonLabel(row.reason)}`)
            .join(", ")}`,
        );
      }
      setPreview(null);
      clearSelection();
      await load(true);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Clear failed");
    } finally {
      setConfirming(false);
    }
  }

  const activeCount = activeNodeFilterCount(filters);
  const filtersActive = activeCount > 0;
  const taskCounts = optionCounts(rows, (row) => String(row.dag_id));
  const operatorCounts = optionCounts(rows, (row) => row.operator ?? "");
  const statusCounts = optionCounts(rows, (row) => row.status);
  const triggerCounts = optionCounts(rows, (row) => (row.scheduled ? "scheduled" : "manual"));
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
      key: "operator",
      label: "Operator",
      ariaLabel: "Operator filter",
      options: operatorOptions.map((option) => ({
        value: option.value,
        label: option.label,
        count: operatorCounts.get(option.value) ?? 0,
      })),
      selected: filters.operators,
      onChange: (operators) => update({ operators }),
    },
    {
      key: "status",
      label: "Status",
      ariaLabel: "Status filter",
      options: NODE_STATUS_OPTIONS.map((option) => ({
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
        leading={
          <Input
            value={nodeDraft}
            onChange={(event) => setNodeDraft(event.target.value)}
            placeholder="Node"
            aria-label="Node filter"
            className="h-8 w-[5.5rem] rounded-full text-xs"
          />
        }
        shown={total}
        total={baselineTotal ?? total}
        onReset={resetFilters}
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
            <span className="font-medium">Could not load node runs.</span> {error}
          </span>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : null}

      {selectionCount > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2">
          <span className="text-sm font-medium text-foreground">
            {selectionCount} selected
          </span>
          {canClearAny ? (
            <>
              <Button
                size="sm"
                className="h-8"
                disabled={preparing}
                onClick={() => void openPreview(false)}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Clear
              </Button>
              <Button
                variant="destructive"
                size="sm"
                className="h-8"
                disabled={preparing}
                onClick={() => void openPreview(true)}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Clear with downstream
              </Button>
            </>
          ) : (
            <span className="text-xs text-fg-muted">You do not have Clear access to any task here.</span>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-8"
            onClick={clearSelection}
          >
            <X className="size-3.5" aria-hidden="true" />
            Clear selection
          </Button>
        </div>
      ) : null}

      {total > rows.length && selectionCount > 0 ? (
        <div className="mb-3 rounded-lg border border-border bg-surface-2/60 px-3 py-2 text-xs text-fg-secondary">
          {selectAllMatching ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              All {Math.min(total, BATCH_MAX)} matching node runs selected (max {BATCH_MAX}).
              <button
                type="button"
                className="font-medium text-primary hover:underline"
                onClick={clearSelection}
              >
                Clear selection
              </button>
            </span>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-2">
              Selected {selected.size} on this page ·
              <button
                type="button"
                className="font-medium text-primary hover:underline"
                onClick={() => setSelectAllMatching(true)}
              >
                Select all {Math.min(total, BATCH_MAX)} matching filter (max {BATCH_MAX})
              </button>
            </span>
          )}
        </div>
      ) : null}

      <div
        className="relative rounded-xl border border-border bg-card shadow-sm"
        aria-busy={loading}
        data-testid="node-runs-table-card"
      >
        <div className="relative overflow-hidden rounded-t-xl">
          <Table className="min-w-[1478px]">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-10">
                  <PageCheckbox
                    checked={allPageSelected || (selectAllMatching && rows.length > 0)}
                    indeterminate={somePageSelected}
                    label="Select all node runs on this page"
                    onChange={togglePage}
                  />
                </TableHead>
                <TableHead className="w-[178px]">Status</TableHead>
                <TableHead className="w-[180px]">Node</TableHead>
                <TableHead className="w-[220px]">Task</TableHead>
                <TableHead className="w-[120px]">Run</TableHead>
                <TableHead className="w-[80px]">Attempt</TableHead>
                <TableHead className="w-[100px] text-right">Duration</TableHead>
                <TableHead className="w-[176px]">Started</TableHead>
                <TableHead className="w-[176px]">Finished</TableHead>
                <TableHead className="w-[220px]">Error</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {initialSkeleton
                ? Array.from({ length: 6 }).map((_value, index) => (
                    <TableRow
                      key={`skeleton-${index}`}
                      data-testid="node-runs-skeleton-row"
                      aria-hidden="true"
                      className="hover:bg-transparent"
                    >
                      <TableCell><Skeleton className="size-4" /></TableCell>
                      <TableCell><Skeleton className="h-5 w-20 rounded-full" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-16" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-8" /></TableCell>
                      <TableCell><Skeleton className="ml-auto h-4 w-12" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                    </TableRow>
                  ))
                : rows.map((row) => {
                    const key = targetKey({ run_id: row.run_id, node_id: row.node_id });
                    const checked = selected.has(key) || selectAllMatching;
                    return (
                      <TableRow key={key} className={cn(checked && "bg-surface-2/60")}>
                        <TableCell>
                          <input
                            type="checkbox"
                            className="size-4 cursor-pointer accent-primary"
                            aria-label={`Select node ${row.node_label} in run ${row.run_id}`}
                            checked={checked}
                            onChange={() => toggleRow(row)}
                          />
                        </TableCell>
                        <TableCell>
                          <StatusTag
                            status={row.status}
                            manual={
                              row.status === "success"
                                ? singleNodeManualMarks(
                                    row.node_id,
                                    row.marked_success_by,
                                    row.marked_success_at,
                                  )
                                : null
                            }
                          />
                          {row.status === "rescheduled" && row.reschedule_at ? (
                            <div className="mt-1 max-w-[13rem] text-[11px] leading-4 text-fg-muted">
                              Next check <TimestampCell value={row.reschedule_at} now={now} />
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell className="max-w-[200px]">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="line-clamp-1 max-w-[180px] text-sm font-medium text-foreground">
                              {row.node_label}
                            </span>
                            {row.operator ? (
                              <Badge variant="outline" className="font-mono text-[11px]">
                                {row.operator}
                              </Badge>
                            ) : null}
                            {row.operator && catalogReady && !knownOperators.has(row.operator) ? (
                              <Badge
                                variant="outline"
                                style={{
                                  borderColor: "var(--tone-failed-border)",
                                  color: "var(--tone-failed-text)",
                                }}
                                title="This operator is not in the current catalog; its plugin may have been removed."
                              >
                                Unavailable
                              </Badge>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-[240px]">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Link
                                href={`/tasks/${row.dag_id}?tab=runs`}
                                className="block max-w-[220px] truncate text-sm text-foreground hover:text-primary hover:underline"
                              >
                                {row.dag_name}
                              </Link>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-sm break-words">
                              {row.dag_name}
                            </TooltipContent>
                          </Tooltip>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Link
                              href={`/runs/${row.run_id}`}
                              className="font-mono text-sm font-medium tabular-nums text-primary hover:underline"
                            >
                              {row.run_id}
                            </Link>
                            <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
                              v{row.version}
                            </Badge>
                            {row.scheduled ? <Badge variant="secondary">Scheduled</Badge> : null}
                            {kindLabel(row.run_kind) ? (
                              <Badge variant="outline">{kindLabel(row.run_kind)}</Badge>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <span className="whitespace-nowrap font-mono text-xs tabular-nums text-fg-secondary">
                            {row.attempt_no}
                            {row.retry_index > 0 ? (
                              <span className="text-fg-muted"> .r{row.retry_index}</span>
                            ) : null}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right">
                          <span className="font-mono text-sm tabular-nums text-fg-secondary">
                            {formatDurationMs(row.duration_ms)}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <TimestampCell value={row.started_at} now={now} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <TimestampCell value={row.finished_at} now={now} />
                        </TableCell>
                        <TableCell>
                          {row.error_summary ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="line-clamp-1 block max-w-[18rem] cursor-default text-xs text-destructive">
                                  {row.error_summary}
                                </span>
                              </TooltipTrigger>
                              <TooltipContent className="max-w-sm break-words">
                                {row.error_summary}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            <span className="text-xs text-fg-muted">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
              {hasLoaded && rows.length === 0 && !rangeError ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={10}>
                    <div className="flex flex-col items-center gap-1 py-12 text-center">
                      <EmptyHint
                        title={
                          error
                            ? "Node runs could not be loaded"
                            : noDagAccess
                              ? "No node runs visible with your current role permissions."
                              : filtersActive
                                ? "No node runs match these filters"
                                : EMPTY_COPY.title
                        }
                        hint={
                          error
                            ? "Use Retry above to load the list again."
                            : noDagAccess
                              ? "Ask an administrator for the View node runs permission on a task to see its node runs."
                              : filtersActive
                                ? "Clear or adjust the filters to see more node runs."
                                : EMPTY_COPY.hint
                        }
                        action={
                          filtersActive && !noDagAccess ? (
                            <Button variant="outline" size="sm" onClick={resetFilters}>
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
              aria-label="Loading node runs"
              data-testid="node-runs-loading-bar"
              className="pointer-events-none absolute inset-x-0 top-10 z-10 h-0.5 overflow-hidden bg-primary/15"
            >
              <span className="block h-full w-1/3 animate-pulse rounded-full bg-primary" />
            </div>
          ) : null}
        </div>
        <ListPager page={page} total={total} disabled={loading} onChange={changePage} />
      </div>

      <Modal
        open={preview !== null}
        title={
          preview?.includeDownstream ? "Clear nodes with downstream" : "Clear selected nodes"
        }
        okText="Clear nodes"
        cancelText="Cancel"
        confirmLoading={confirming}
        okButtonProps={{ danger: true }}
        onCancel={() => {
          if (!confirming) setPreview(null);
        }}
        onOk={() => void confirmClear()}
      >
        {preview ? (
          <div className="space-y-3 text-sm text-fg-secondary">
            <p className="text-foreground">
              Will affect {preview.data.affected_runs} run
              {preview.data.affected_runs === 1 ? "" : "s"} and clear{" "}
              {preview.data.expanded_nodes} node
              {preview.data.expanded_nodes === 1 ? "" : "s"} (expanded from{" "}
              {preview.data.selected_nodes} selected).
            </p>
            {preview.data.capped ? (
              <p className="text-xs text-fg-muted">
                Capped at {BATCH_MAX} node targets for one batch.
              </p>
            ) : null}
            {preview.data.skipped.length > 0 ? (
              <div>
                <div className="mb-1 text-xs font-medium text-foreground">Skipped runs</div>
                <ul className="list-disc space-y-1 pl-5 text-xs">
                  {preview.data.skipped.map((row) => (
                    <li key={`${row.run_id}-${row.reason}`}>
                      Run {row.run_id}: {reasonLabel(row.reason)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </>
  );
}

function PageCheckbox({
  checked,
  indeterminate,
  label,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="size-4 cursor-pointer accent-primary"
      aria-label={label}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

function reasonLabel(reason: string): string {
  return reason.replace(/[:_]+/g, " ").trim();
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = body.detail;
    if (typeof detail === "string") return detail;
    if (detail && typeof detail === "object" && "message" in detail) {
      const message = (detail as Record<string, unknown>).message;
      if (typeof message === "string") return message;
    }
  }
  return `Request failed (${status})`;
}
