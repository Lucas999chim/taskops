"use client";

import { ArrowUpRight, RefreshCw, ScrollText } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { StatusTag } from "@/components/StatusTag";
import { Button } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import { formatDurationMs, formatInMacau, kindLabel, readDisplayKind, type DisplayKind } from "@/lib/runDisplay";
import { isSessionEnding } from "@/lib/session";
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
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (isSessionEnding()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch(pagePath(`/dags/${taskId}/runs`, page));
      const body: unknown = await response.json().catch(() => null);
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
    } catch (cause: unknown) {
      setRuns([]);
      setTotal(0);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, [taskId, page]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  return (
    <section aria-label="Run history" className="rounded-xl border border-border bg-card shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">History</h2>
          <p className="mt-0.5 text-xs text-fg-muted">
            Formal runs for this task, newest first. Pick one to read its segmented log.
          </p>
        </div>
        <Button size="small" onClick={() => void load()} loading={loading}>
          <RefreshCw className={cn("size-4", loading && "animate-spin")} aria-hidden="true" />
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

      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-border text-[11px] uppercase tracking-wide text-fg-muted">
              <th className="px-4 py-2 font-medium">Run</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Version</th>
              <th className="px-3 py-2 font-medium">Started</th>
              <th className="px-3 py-2 font-medium">Duration</th>
              <th className="px-3 py-2 font-medium">Trigger</th>
              <th className="px-4 py-2 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && runs.length === 0
              ? Array.from({ length: 4 }).map((_value, index) => (
                  <tr key={`skeleton-${index}`} className="border-b border-border/60">
                    <td colSpan={7} className="px-4 py-3">
                      <div className="h-4 w-full animate-pulse rounded bg-surface-2" />
                    </td>
                  </tr>
                ))
              : runs.map((run) => (
                  <tr key={run.id} className="border-b border-border/60 last:border-0">
                    <td className="px-4 py-2 font-mono text-xs tabular-nums">#{run.id}</td>
                    <td className="px-3 py-2"><StatusTag status={run.status} /></td>
                    <td className="px-3 py-2 text-xs tabular-nums text-fg-secondary">v{run.version}</td>
                    <td className="px-3 py-2 text-xs tabular-nums text-fg-secondary">
                      {formatInMacau(run.started_at ?? run.created_at)}
                    </td>
                    <td className="px-3 py-2 text-xs tabular-nums text-fg-secondary">
                      {formatDurationMs(durationMs(run))}
                    </td>
                    <td className="px-3 py-2 text-xs text-fg-muted">
                      {run.scheduled ? "Scheduled" : kindLabel(run.kind)}
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex items-center justify-end gap-1.5">
                        <Button size="small" onClick={() => onViewRun(run.id)}>
                          <ScrollText className="size-3.5" aria-hidden="true" />
                          View logs
                        </Button>
                        <a
                          href={`/runs/${run.id}`}
                          className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                        >
                          <ArrowUpRight className="size-3.5" aria-hidden="true" />
                          DAG
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
          </tbody>
        </table>
      </div>

      {!loading && runs.length === 0 && !error ? (
        <div className="px-4 py-12">
          <EmptyHint
            title="No runs yet"
            hint="Run the task from the Run tab. Scheduled runs appear here too."
          />
        </div>
      ) : null}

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
