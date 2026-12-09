"use client";

import { RefreshCw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { FilterBar, FilterSelect, TaskSelect, TimeRangeField } from "@/components/RunFilterControls";
import { useSession } from "@/components/SessionGate";
import { StatusTag } from "@/components/StatusTag";
import { TimestampCell } from "@/components/TimestampCell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import {
  knownOperatorIds,
  operatorFilterOptions,
  useOperatorCatalog,
} from "@/lib/operatorCatalog";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  NODE_STATUS_OPTIONS,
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

const KIND_OPTIONS: { label: string; value: "formal" | "debug" }[] = [
  { label: "Formal", value: "formal" },
  { label: "Debug", value: "debug" },
];

const TRIGGER_OPTIONS = [
  { label: "All triggers", value: "" },
  { label: "Scheduled", value: "scheduled" },
  { label: "Manual", value: "manual" },
];

const EMPTY_COPY = {
  title: "No node runs yet",
  hint: "Trigger a task and its node attempts appear here, one row per node.",
};

export function NodeRunsView({ tasks }: { tasks: { id: number; name: string }[] }) {
  const searchParams = useSearchParams();
  const { me } = useSession();
  const canClearAny = Boolean(me?.is_global_admin || me?.can_clear_any);
  const { message } = App.useApp();
  const [filters, setFilters] = useState<NodeRunFilters>(() => nodeFiltersFromParams(searchParams));
  const [nodeDraft, setNodeDraft] = useState("");
  const [rows, setRows] = useState<NodeRunRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState<Map<string, Target>>(() => new Map());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const requestSeq = useRef(0);
  const operatorCatalog = useOperatorCatalog(Boolean(me));
  const operatorOptions = useMemo(
    () => operatorFilterOptions(operatorCatalog.entries, filters.operator),
    [filters.operator, operatorCatalog.entries],
  );
  const knownOperators = useMemo(
    () => knownOperatorIds(operatorCatalog.entries),
    [operatorCatalog.entries],
  );
  const catalogReady = operatorCatalog.status === "ready";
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
        setRows([]);
        setTotal(0);
        if (!silent) setLoading(false);
        return;
      }
      try {
        const query = buildNodeRunQuery(filters, Date.now());
        const response = await apiFetch(pagePath(`/node-runs?${query}`, page));
        const body: unknown = await response.json().catch(() => null);
        if (seq !== requestSeq.current) return;
        if (!response.ok) {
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
        setRows(parsed.items);
        setTotal(parsed.meta.total);
        setNow(Date.now());
      } catch (cause: unknown) {
        if (seq !== requestSeq.current) return;
        setRows([]);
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
            .map((row) => `run #${row.run_id} ${reasonLabel(row.reason)}`)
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

  return (
    <>
      <FilterBar
        activeCount={activeCount}
        onReset={resetFilters}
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
              <RefreshCw className={cn("size-4", loading && "animate-spin")} aria-hidden="true" />
            </Button>
          </>
        }
      >
        <div
          role="group"
          aria-label="Node run kind"
          className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface-2/70 p-0.5"
        >
          {KIND_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={filters.kind === option.value}
              onClick={() => update({ kind: option.value })}
              className={cn(
                "rounded-[6px] px-2 py-1 text-xs font-medium outline-none transition-[color,background-color,box-shadow] duration-150 ease-[var(--ease-precision)] focus-visible:ring-2 focus-visible:ring-ring/60",
                filters.kind === option.value
                  ? "bg-surface text-foreground shadow-sm"
                  : "text-fg-muted hover:text-fg-secondary",
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        <TaskSelect tasks={tasks} value={filters.dagId} onChange={(dagId) => update({ dagId })} />
        <Input
          value={nodeDraft}
          onChange={(event) => setNodeDraft(event.target.value)}
          placeholder="Node"
          aria-label="Node filter"
          className="h-8 w-[5.5rem] text-xs"
        />
        <FilterSelect
          label="Operator filter"
          value={filters.operator}
          options={operatorOptions}
          onChange={(operator) => update({ operator })}
          className="w-[8rem]"
        />
        <FilterSelect
          label="Status filter"
          value={filters.status}
          options={NODE_STATUS_OPTIONS}
          onChange={(status) => update({ status })}
          className="w-[7.5rem]"
        />
        <FilterSelect
          label="Trigger filter"
          value={filters.trigger}
          options={TRIGGER_OPTIONS}
          onChange={(trigger) => update({ trigger: trigger as TriggerFilter })}
          className="w-[7.25rem]"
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
        className="relative overflow-x-auto rounded-xl border border-border bg-card shadow-sm"
        aria-busy={loading}
      >
        <Table className="min-w-[1320px]">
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
              <TableHead className="w-[110px]">Status</TableHead>
              <TableHead className="w-[180px]">Node</TableHead>
              <TableHead className="w-[210px]">Task</TableHead>
              <TableHead className="w-[170px]">Run</TableHead>
              <TableHead className="w-[88px]">Attempt</TableHead>
              <TableHead className="w-[104px] text-right">Duration</TableHead>
              <TableHead className="w-[136px]">Started</TableHead>
              <TableHead className="w-[122px]">Finished</TableHead>
              <TableHead className="w-[240px]">Error</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && rows.length === 0
              ? Array.from({ length: 6 }).map((_value, index) => (
                  <TableRow key={`skeleton-${index}`} className="hover:bg-transparent">
                    <TableCell><Skeleton className="size-4" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-20 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-40" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-28" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-8" /></TableCell>
                    <TableCell><Skeleton className="ml-auto h-4 w-12" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                    <TableCell><Skeleton className="h-4 w-20" /></TableCell>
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
                        <StatusTag status={row.status} />
                      </TableCell>
                      <TableCell>
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="line-clamp-1 max-w-[22rem] text-sm font-medium text-foreground">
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
                      <TableCell>
                        <Link
                          href={`/tasks/${row.dag_id}?tab=runs`}
                          className="line-clamp-1 max-w-[20rem] text-sm text-foreground hover:text-primary hover:underline"
                        >
                          {row.dag_name}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link
                            href={`/runs/${row.run_id}`}
                            className="font-mono text-sm font-medium tabular-nums text-primary hover:underline"
                          >
                            #{row.run_id}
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
                      <TableCell>
                        <span className="font-mono text-xs tabular-nums text-fg-secondary">
                          #{row.attempt_no}
                          {row.retry_index > 0 ? (
                            <span className="text-fg-muted"> .r{row.retry_index}</span>
                          ) : null}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <span className="font-mono text-sm tabular-nums text-fg-secondary">
                          {formatDurationMs(row.duration_ms)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <TimestampCell value={row.started_at} now={now} />
                      </TableCell>
                      <TableCell>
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
            {!loading && rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={10}>
                  <div className="flex flex-col items-center gap-1 py-12 text-center">
                    <EmptyHint
                      title={error ? "Node runs could not be loaded" : EMPTY_COPY.title}
                      hint={error ? "Use Retry above to load the list again." : EMPTY_COPY.hint}
                    />
                  </div>
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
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
                      Run #{row.run_id}: {reasonLabel(row.reason)}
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
