"use client";

import { ArrowUpRight, RefreshCw, ScrollText } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { StatusTag } from "@/components/StatusTag";
import { TimestampCell } from "@/components/TimestampCell";
import { Button } from "@/components/ui/kit";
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
import { formatDurationMs, readDisplayKind, triggerLabel, type DisplayKind } from "@/lib/runDisplay";
import { isSessionEnding } from "@/lib/session";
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
  };
}

export function TaskHistoryPanel({
  taskId,
  onViewRun,
}: {
  taskId: number;
  onViewRun: (runId: number) => void;
}) {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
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
    if (isSessionEnding()) {
      setLoading(false);
      return;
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
  }, [taskId, page]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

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
        <Button size="small" onClick={() => void load()} loading={delayed}>
          <RefreshCw className={cn("size-4", delayed && "animate-spin")} aria-hidden="true" />
          Refresh
        </Button>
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
              <TableHead className="h-9 px-4 py-2 text-right text-[11px]">Actions</TableHead>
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
                    <TableCell className="px-4 py-2">
                      <Skeleton className="ml-auto h-7 w-36" />
                    </TableCell>
                  </TableRow>
                ))
              : runs.map((run) => (
                  <TableRow key={run.id} className="hover:bg-surface-2/60">
                    <TableCell className="whitespace-nowrap px-4 py-2 font-mono text-xs tabular-nums">
                      {run.id}
                    </TableCell>
                    <TableCell className="px-3 py-2">
                      <StatusTag status={run.status} />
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
                    <TableCell className="px-4 py-2">
                      <div className="flex items-center justify-end gap-1.5">
                        <Button size="small" onClick={() => onViewRun(run.id)}>
                          <ScrollText className="size-3.5" aria-hidden="true" />
                          View logs
                        </Button>
                        <Link
                          href={`/runs/${run.id}`}
                          className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md border border-border px-2 text-xs text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                        >
                          <ArrowUpRight className="size-3.5" aria-hidden="true" />
                          DAG
                        </Link>
                      </div>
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
