"use client";

import { ArrowUpRight, GitCompare, RefreshCw, ScrollText } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { StatusTag } from "@/components/StatusTag";
import { TimestampCell } from "@/components/TimestampCell";
import {
  DRAFT_SELECTION,
  VersionDiffDialog,
  versionSelection,
} from "@/components/VersionDiffDialog";
import { Button, RowActionsMenu } from "@/components/ui/kit";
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
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { formatDurationMs, readDisplayKind, triggerLabel, type DisplayKind } from "@/lib/runDisplay";
import { readManualMarks, type ManualMarks } from "@/lib/markSuccessDisplay";
import { isSessionEnding } from "@/lib/session";
import { diffDefinitions } from "@/lib/versionDiff";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
import { cn } from "@/lib/utils";

type RunRow = {
  id: number;
  status: string;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  kind: DisplayKind;
  version: number;
  scheduled: boolean;
  manual_marks: ManualMarks | null;
};

function readRunRow(raw: unknown): RunRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.status !== "string") return null;
  return {
    id: row.id,
    status: row.status,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
    kind: readDisplayKind(row.kind) ?? "formal",
    version: typeof row.version === "number" ? row.version : 0,
    scheduled: row.scheduled === true,
    manual_marks: readManualMarks(row.manual_marks),
  };
}

type HistoryVersionRow = {
  id: number;
  version: number;
  is_active: boolean;
  archived: boolean;
  definition?: unknown;
};

function readHistoryVersions(body: unknown): HistoryVersionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: HistoryVersionRow[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "number" || typeof record.version !== "number") continue;
    rows.push({
      id: record.id,
      version: record.version,
      is_active: record.is_active === true,
      archived: record.archived === true,
      definition: record.definition,
    });
  }
  return rows;
}

function readHistoryDraft(body: unknown): unknown | null {
  if (!body || typeof body !== "object" || !("definition" in body)) return null;
  const definition = (body as { definition?: unknown }).definition;
  return typeof definition === "object" && definition !== null && !Array.isArray(definition)
    ? definition
    : null;
}

type CachedHistoryPage = {
  items: RunRow[];
  total: number;
};

export function TaskHistoryPanel({
  taskId,
  onViewRun,
  active = true,
  canCompare = true,
}: {
  taskId: number;
  onViewRun: (runId: number) => void;
  /** False while another workspace tab is showing; re-checks the draft on return. */
  active?: boolean;
  /** False when the caller lacks task.view_dag and task.edit on this task. */
  canCompare?: boolean;
}) {
  const [page, setPage] = useState(1);
  const cacheKey = `task-runs:${taskId}:p=${page}`;
  const [runs, setRuns] = useState<RunRow[]>(
    () => getQueryCache<CachedHistoryPage>(cacheKey)?.items ?? [],
  );
  const [total, setTotal] = useState(
    () => getQueryCache<CachedHistoryPage>(cacheKey)?.total ?? 0,
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<CachedHistoryPage>(cacheKey) === undefined,
  );
  const [hasLoaded, setHasLoaded] = useState(
    () => getQueryCache<CachedHistoryPage>(cacheKey) !== undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffSeed, setDiffSeed] = useState<{ base: string; target: string }>({
    base: "",
    target: "",
  });
  const [compareSeed, setCompareSeed] = useState<{ base: string; target: string }>({
    base: "",
    target: "",
  });
  const [activeSelection, setActiveSelection] = useState<string | null>(null);
  const [draftAhead, setDraftAhead] = useState(false);
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const delayed = useDelayedFlag(loading, 150);
  const initialSkeleton = !hasLoaded && delayed;
  const refreshBar = hasLoaded && delayed;

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    const epoch = getQueryCacheEpoch();
    if (isSessionEnding()) {
      setLoading(false);
      return;
    }
    const cached = getQueryCache<CachedHistoryPage>(cacheKey);
    if (cached) {
      setRuns(cached.items);
      setTotal(cached.total);
      setHasLoaded(true);
    }
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch(pagePath(`/dags/${taskId}/runs`, page), {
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
      const parsed = parsePage(body, readRunRow);
      if (!parsed) {
        setRuns([]);
        setTotal(0);
        setError("Run history has an unexpected format");
        return;
      }
      const target = lastPage(parsed.meta.total, parsed.meta.limit);
      if (page > target) {
        setPage(target);
        return;
      }
      setQueryCache(cacheKey, { items: parsed.items, total: parsed.meta.total }, { epoch });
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
  }, [cacheKey, taskId, page]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const checkDraft = useCallback(async () => {
    if (isSessionEnding()) {
      setDraftAhead(false);
      setActiveSelection(null);
      return;
    }
    try {
      const [versionResponse, draftResponse] = await Promise.all([
        apiFetch(`/dags/${taskId}/versions`),
        apiFetch(`/dags/${taskId}/draft`),
      ]);
      if (!versionResponse.ok) {
        setDraftAhead(false);
        setActiveSelection(null);
        return;
      }
      const versionBody: unknown = await versionResponse.json().catch(() => null);
      const draftBody: unknown = draftResponse.ok
        ? await draftResponse.json().catch(() => null)
        : null;
      const rows = readHistoryVersions(versionBody);
      if (!rows) {
        setDraftAhead(false);
        setActiveSelection(null);
        return;
      }
      const draftDefinition = draftResponse.ok ? readHistoryDraft(draftBody) : null;
      const sorted = [...rows].sort((left, right) => right.version - left.version);
      if (sorted.length >= 2) {
        setCompareSeed({
          base: versionSelection(sorted[1].id),
          target: versionSelection(sorted[0].id),
        });
      } else if (sorted.length === 1) {
        const only = versionSelection(sorted[0].id);
        setCompareSeed({ base: only, target: draftDefinition ? DRAFT_SELECTION : only });
      } else if (draftDefinition) {
        setCompareSeed({ base: DRAFT_SELECTION, target: DRAFT_SELECTION });
      } else {
        setCompareSeed({ base: "", target: "" });
      }
      const activeRow = sorted.find((row) => row.is_active && !row.archived) ?? null;
      if (!activeRow || draftDefinition === null || activeRow.definition === undefined) {
        setActiveSelection(null);
        setDraftAhead(false);
        return;
      }
      setActiveSelection(versionSelection(activeRow.id));
      setDraftAhead(!diffDefinitions(activeRow.definition, draftDefinition).identical);
    } catch {
      setDraftAhead(false);
      setActiveSelection(null);
    }
  }, [taskId]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => {
      void checkDraft();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [active, checkDraft]);

  function openCompare() {
    setDiffSeed(compareSeed);
    setDiffOpen(true);
  }

  function openCompareWithActive() {
    if (!activeSelection) return;
    setDiffSeed({ base: activeSelection, target: DRAFT_SELECTION });
    setDiffOpen(true);
  }

  return (
    <section
      aria-label="Run history"
      className="rounded-xl border border-border bg-card shadow-sm"
      aria-busy={loading ? "true" : undefined}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">History</h2>
          <p className="mt-0.5 text-xs text-fg-muted">
            Formal runs for this task, newest first. Pick one to read its segmented log.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canCompare ? (
            <Button size="small" onClick={openCompare} data-testid="compare-versions-button">
              <GitCompare className="size-4" aria-hidden="true" />
              Compare
            </Button>
          ) : null}
          {canCompare && draftAhead && activeSelection ? (
            <Button
              size="small"
              onClick={openCompareWithActive}
              data-testid="compare-with-active-button"
            >
              <GitCompare className="size-4" aria-hidden="true" />
              Compare with Active
            </Button>
          ) : null}
          <Button
            size="small"
            onClick={() => {
              void load();
              void checkDraft();
            }}
            loading={delayed}
          >
            <RefreshCw className={cn("size-4", delayed && "animate-spin")} aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>

      {error ? (
        <div role="alert" className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-destructive">
          <span>{error}</span>
          <Button size="small" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : null}

      <div className="relative">
        <Table className="min-w-[960px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-9 w-[96px] px-4 py-2 text-[11px]">Run</TableHead>
              <TableHead className="h-9 w-[120px] px-3 py-2 text-[11px]">Status</TableHead>
              <TableHead className="h-9 w-[88px] px-3 py-2 text-[11px]">Version</TableHead>
              <TableHead className="h-9 w-[200px] px-3 py-2 text-[11px]">Started</TableHead>
              <TableHead className="h-9 w-[110px] px-3 py-2 text-[11px]">Duration</TableHead>
              <TableHead className="h-9 px-3 py-2 text-[11px]">Trigger</TableHead>
              <TableHead className="h-9 w-[72px] px-3 py-2 text-right text-[11px]">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {initialSkeleton
              ? Array.from({ length: 4 }).map((_value, index) => (
                  <TableRow
                    key={`skeleton-${index}`}
                    data-testid="task-history-skeleton"
                    aria-hidden="true"
                    className="hover:bg-transparent"
                  >
                    <TableCell className="px-4 py-2">
                      <Skeleton className="h-4 w-10" />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <Skeleton className="h-5 w-20 rounded-full" />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <Skeleton className="h-4 w-8" />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <Skeleton className="h-4 w-36" />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <Skeleton className="h-4 w-16" />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <Skeleton className="ml-auto h-7 w-8" />
                    </TableCell>
                  </TableRow>
                ))
              : runs.map((run) => (
                  <TableRow
                    key={run.id}
                    className="cursor-pointer hover:bg-surface-2/60"
                    onClick={(event) => {
                      const target = event.target as HTMLElement | null;
                      if (target?.closest("a,button,[role='menuitem'],[role='menu']")) return;
                      onViewRun(run.id);
                    }}
                  >
                    <TableCell className="whitespace-nowrap px-4 py-2 font-mono text-xs tabular-nums">
                      <Link
                        href={`/runs/${run.id}`}
                        style={{ color: "#2563EB" }}
                        className="hover:underline"
                        onClick={(event) => event.stopPropagation()}
                      >
                        {run.id}
                      </Link>
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <StatusTag status={run.status} manual={run.manual_marks} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap px-3 py-2 text-xs tabular-nums text-fg-secondary">
                      v{run.version}
                    </TableCell>
                    <TableCell className="whitespace-nowrap px-3 py-2 text-xs tabular-nums text-fg-secondary">
                      <TimestampCell value={run.started_at ?? run.created_at} now={now} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap px-3 py-2 text-xs tabular-nums text-fg-secondary">
                      {formatDurationMs(durationMs(run))}
                    </TableCell>
                    <TableCell className="px-3 py-2 text-xs text-fg-muted">
                      {triggerLabel(run)}
                    </TableCell>
                    <TableCell className="px-3 py-2 text-right">
                      <RowActionsMenu
                        label={`Actions for run ${run.id}`}
                        items={[
                          {
                            key: "view-logs",
                            label: "View logs",
                            icon: <ScrollText aria-hidden="true" />,
                            onSelect: () => onViewRun(run.id),
                          },
                          {
                            key: "dag",
                            label: "DAG",
                            icon: <ArrowUpRight aria-hidden="true" />,
                            href: `/runs/${run.id}`,
                          },
                        ]}
                      />
                    </TableCell>
                  </TableRow>
                ))}
            {hasLoaded && runs.length === 0 && !error ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7}>
                  <div className="px-4 py-4">
                    <EmptyHint
                      title="No runs yet"
                      hint="Run the task from the Run tab. Scheduled runs appear here too."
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
            aria-label="Loading run history"
            data-testid="task-history-loading-bar"
            className="pointer-events-none absolute inset-x-0 top-9 h-0.5 overflow-hidden bg-primary/15"
          >
            <span className="block h-full w-1/3 animate-pulse rounded-full bg-primary" />
          </div>
        ) : null}
      </div>

      <ListPager page={page} total={total} disabled={loading} onChange={setPage} />
      <VersionDiffDialog
        open={diffOpen}
        onOpenChange={setDiffOpen}
        taskId={taskId}
        initialBase={diffSeed.base}
        initialTarget={diffSeed.target}
      />
    </section>
  );
}

function durationMs(row: RunRow): number | null {
  if (!row.started_at || !row.finished_at) return null;
  const started = Date.parse(row.started_at);
  const finished = Date.parse(row.finished_at);
  if (Number.isNaN(started) || Number.isNaN(finished)) return null;
  return Math.max(0, finished - started);
}

function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  return typeof detail === "string" ? detail : `Request failed (${status})`;
}
