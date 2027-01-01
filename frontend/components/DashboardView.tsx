"use client";

import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Gauge,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ServerCog,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import { PageHeader } from "@/components/PageHeader";
import { TimeRangeField } from "@/components/RunFilterControls";
import { StatusTag } from "@/components/StatusTag";
import { useTriggerRun } from "@/components/TriggerRunModal";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Select } from "@/components/ui/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import {
  markedRunSummary,
  runMiniManualMarks,
  type ManualMarks,
} from "@/lib/markSuccessDisplay";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
import {
  healthCounts,
  orderHealthTasks,
  systemHealthFooter,
  taskHealthPageSize,
  type TaskHealthFilter,
} from "@/lib/dashboardHealth";
import {
  DASHBOARD_RANGES,
  customRangeError,
  dashboardQuery,
  dashboardRunsHref,
  failedRunsHref,
  useDashboardTimeSelection,
  type DashboardRangeKind,
} from "@/lib/dashboardRange";
import {
  oracleDriverMismatchMessage,
  oracleDriverModeLabel,
  oracleDriverWorkerLabel,
  readOracleDriverStatus,
} from "@/lib/systemSettings";
import { clampPage, pageSlice } from "@/lib/pagination";
import { useDocumentVisible } from "@/lib/useDocumentVisible";
import {
  formatInMacau,
  formatMacauCompact,
  formatRelativeTime,
  queueDelayLabel,
  timestampTitle,
} from "@/lib/runDisplay";
import {
  hasTaskPermission,
  isGlobalAdmin,
  isSessionEnding,
  type TaskPermission,
} from "@/lib/session";
import { cn } from "@/lib/utils";
import { useSession } from "@/components/SessionGate";

type RunMini = {
  id: number;
  status: string;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  is_marked_success?: boolean;
  marked_success_actors?: string[];
  marked_success_at?: string | null;
  manual_marks?: ManualMarks | null;
};

type DashboardTask = {
  id: number;
  name: string;
  folder_id: number | null;
  folder_name: string | null;
  is_enabled?: boolean;
  published: boolean;
  permissions: TaskPermission[];
  last_run: RunMini | null;
  recent_runs: RunMini[];
  runs_in_range: number;
  failed_in_range: number;
  marked_succeeded: number;
  success_rate: number | null;
  schedule_enabled: boolean;
  schedule_timezone: string | null;
  schedule_next_run_at: string | null;
};

type IssueRow = {
  run_id: number;
  dag_id: number;
  dag_name: string;
  status: string;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  queue_delay_ms: number | null;
  failed_nodes: number;
  node_id: string | null;
  failure_cause: string | null;
  can_clear: boolean;
};

type SystemHealth = {
  queue_depth: number;
  running_runs: number;
  running_nodes: number;
  last_worker_heartbeat_at: string | null;
  stale_after_seconds: number;
  node_stall_after_seconds: number;
  stale_runs: number;
  oracle_driver_mode?: "thin" | "thick";
  worker_oracle_driver_mode?: "thin" | "thick" | null;
  worker_oracle_driver_modes?: unknown;
  oracle_driver_mismatch?: boolean;
};

type DashboardPayload = {
  range: { kind: DashboardRangeKind; from: string; to: string; timezone: string };
  folder_id: number | null;
  kpis: {
    total_runs: number;
    succeeded: number;
    marked_succeeded: number;
    failed: number;
    cancelled: number;
    running: number;
    queued: number;
    success_rate: number | null;
    avg_queue_delay_seconds: number | null;
    failed_nodes: number;
    active_issues: number;
  };
  failure_alert: { has_failures: boolean; failed_runs: number; failed_nodes: number };
  folders: { id: number; name: string; task_count: number }[];
  tasks: DashboardTask[];
  issues: { recent_runs: IssueRow[]; failed_nodes: number };
  system_health: SystemHealth | null;
};

const DOT_COLOR: Record<string, string> = {
  success: "var(--tone-success-dot)",
  failed: "var(--tone-failed-dot)",
  running: "var(--tone-running-dot)",
  queued: "var(--tone-queued-dot)",
  cancelled: "var(--tone-cancelled-dot)",
};

function percent(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(value % 1 === 0 ? 0 : 1)}%`;
}

function delayText(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

function scheduleLabel(task: DashboardTask): string {
  if (task.is_enabled === false) return "Disabled";
  if (!task.schedule_enabled) return "Manual";
  if (!task.schedule_next_run_at) return "Scheduled";
  const when = formatInMacau(task.schedule_next_run_at);
  return `Next ${when}`;
}

function runErrorText(issue: IssueRow): string | null {
  if (issue.status !== "failed") return null;
  if (issue.node_id) {
    const cause = issue.failure_cause ? ` (${issue.failure_cause.replace(/_/g, " ")})` : "";
    return `Node ${issue.node_id} failed${cause}`;
  }
  return "Run failed";
}

function readPayload(value: unknown): DashboardPayload | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (!row.kpis || typeof row.kpis !== "object") return null;
  if (!Array.isArray(row.tasks) || !row.issues || typeof row.issues !== "object") return null;
  return value as DashboardPayload;
}

export function DashboardView() {
  const { me } = useSession();
  const admin = isGlobalAdmin(me);
  const schedulerPaused = me?.scheduler_paused?.paused === true;
  const [timeSelection, setTimeSelection] = useDashboardTimeSelection();
  const { range: kind, from, to } = timeSelection;
  const [folderId, setFolderId] = useState("all");
  const queryKey = dashboardQuery(kind, from, to, folderId);
  const cacheKey = `dashboard:${queryKey}`;
  const [data, setData] = useState<DashboardPayload | null>(
    () => getQueryCache<DashboardPayload>(cacheKey) ?? null,
  );
  const [loading, setLoading] = useState(() => !getQueryCache<DashboardPayload>(cacheKey));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [healthFilter, setHealthFilter] = useState<TaskHealthFilter>("all");
  const [taskSearch, setTaskSearch] = useState("");
  const [taskPage, setTaskPage] = useState(1);
  const visible = useDocumentVisible();
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const cachedCurrent = getQueryCache<DashboardPayload>(cacheKey);
  const displayedData = error ? null : (cachedCurrent ?? data);
  const showSkeleton = useDelayedFlag(loading && !displayedData, 180);

  const rangeError = kind === "custom" ? customRangeError(from, to) : null;

  const load = useCallback(
    async (silent = false) => {
      if (isSessionEnding()) return;
      if (kind === "custom" && customRangeError(from, to)) {
        abortRef.current?.abort();
        requestSeq.current += 1;
        setData(null);
        setLoading(false);
        setRefreshing(false);
        setError(null);
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const epoch = getQueryCacheEpoch();
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      const hasCached = getQueryCache<DashboardPayload>(cacheKey) !== undefined;
      if (silent || hasCached) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const response = await apiFetch(`/dashboard/summary?${queryKey}`, {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (seq !== requestSeq.current) return;
        if (!response.ok) {
          invalidateQueryCacheForStatus(cacheKey, response.status);
          setData(null);
          setError(explain(body, response.status));
          return;
        }
        const parsed = readPayload(body);
        if (!parsed) {
          setData(null);
          setError("Dashboard data has an unexpected format");
          return;
        }
        setQueryCache(cacheKey, parsed, { epoch });
        setData(parsed);
        setNow(Date.now());
      } catch (cause: unknown) {
        if (seq !== requestSeq.current) return;
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setData(null);
        setError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [cacheKey, from, kind, queryKey, to],
  );

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [load, visible]);

  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(() => void load(true), 45_000);
    return () => window.clearInterval(timer);
  }, [load, visible]);

  const { openRun, triggeringId, modal } = useTriggerRun(() => load(true));

  const folders = displayedData?.folders ?? [];
  const tasks = useMemo(() => displayedData?.tasks ?? [], [displayedData]);
  const issues = displayedData?.issues.recent_runs ?? [];
  const kpis = displayedData?.kpis;
  const health = useMemo(() => healthCounts(tasks), [tasks]);
  const visibleTasks = useMemo(() => {
    const needle = taskSearch.trim().toLowerCase();
    return orderHealthTasks(tasks, healthFilter).filter(
      (task) =>
        needle === "" ||
        task.name.toLowerCase().includes(needle) ||
        String(task.id).includes(needle),
    );
  }, [healthFilter, taskSearch, tasks]);
  const taskPageSize = useTaskHealthPageSize();
  const safeTaskPage = clampPage(taskPage, visibleTasks.length, taskPageSize);
  const pagedTasks = pageSlice(visibleTasks, safeTaskPage, taskPageSize);

  function pickHealthFilter(next: TaskHealthFilter) {
    setHealthFilter(next);
    setTaskPage(1);
  }

  function searchTasks(next: string) {
    setTaskSearch(next);
    setTaskPage(1);
  }

  const emptyState = useMemo(() => {
    if (!displayedData || displayedData.tasks.length > 0) return null;
    if (folders.length === 0 && displayedData.folder_id === null) {
      return {
        title: admin ? "No tasks yet" : "No tasks are shared with you",
        hint: admin
          ? "Create a task, publish a version, and this dashboard fills in after the first run."
          : "Ask an administrator for task.view on a task or one of its folders. Your dashboard stays empty until then.",
      };
    }
    return {
      title: "No tasks in this folder",
      hint: "Choose another folder, or clear the folder filter to see every task you can view.",
    };
  }, [admin, displayedData, folders.length]);

  return (
    <>
      <PageHeader
        title="Dashboard"
        extra={
          <div className="flex flex-wrap items-center gap-2">
            <Select<string>
              id="dashboard-folder"
              aria-label="Folder filter"
              value={folderId}
              onChange={(next) => {
                setFolderId(next ?? "all");
                setTaskPage(1);
              }}
              className="h-8 w-44 text-xs"
              options={[
                { value: "all", label: "All folders" },
                ...folders.map((folder) => ({
                  value: String(folder.id),
                  label: folder.name,
                })),
              ]}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => void load(true)}
              disabled={refreshing || Boolean(rangeError)}
            >
              <RefreshCw className={cn(refreshing && "animate-spin")} aria-hidden="true" />
              Refresh
            </Button>
          </div>
        }
      />

      <div className="mb-5 flex flex-col gap-3 rounded-xl border border-border bg-surface-2/60 p-2 sm:flex-row sm:items-center">
        <TimeRangeField<DashboardRangeKind>
          value={kind}
          options={DASHBOARD_RANGES}
          from={from}
          to={to}
          error={rangeError}
          onChange={(nextRange) => {
            setTaskPage(1);
            setTimeSelection({ range: nextRange, from, to });
          }}
          customContent={
            <div className="flex flex-wrap items-center gap-2 sm:ml-1">
              <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                <span id="dashboard-from-label">From</span>
                <DatePicker
                  ariaLabel="From date"
                  value={from}
                  max={to || undefined}
                  onChange={(nextFrom) => {
                    setTimeSelection({ range: "custom", from: nextFrom, to });
                    setTaskPage(1);
                  }}
                />
              </div>
              <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                <span id="dashboard-to-label">To</span>
                <DatePicker
                  ariaLabel="To date"
                  value={to}
                  min={from || undefined}
                  onChange={(nextTo) => {
                    setTimeSelection({ range: "custom", from, to: nextTo });
                    setTaskPage(1);
                  }}
                />
              </div>
            </div>
          }
        />
        <span className="text-[11px] text-fg-muted sm:ml-auto">
          {displayedData
            ? `Macau time · ${formatInMacau(displayedData.range.from)} → ${formatInMacau(displayedData.range.to)}`
            : "Macau time (UTC+8)"}
        </span>
      </div>

      {rangeError ? (
        <div
          role="alert"
          className="mb-5 rounded-xl border border-[var(--tone-cancelled-border)] bg-[var(--tone-cancelled-bg)] px-4 py-3 text-sm text-[var(--tone-cancelled-text)]"
        >
          {rangeError}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-[var(--tone-failed-border)] bg-[var(--tone-failed-bg)] px-4 py-3 text-sm text-[var(--tone-failed-text)]"
        >
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : null}

      {displayedData?.failure_alert.has_failures ? (
        <div
          data-testid="failure-banner"
          className="mb-5 flex flex-col gap-3 rounded-xl border border-[var(--tone-failed-border)] bg-[var(--tone-failed-bg)] px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-3">
            <TriangleAlert
              className="mt-0.5 size-4 shrink-0 text-[var(--tone-failed-text)]"
              aria-hidden="true"
            />
            <div>
              <div className="text-sm font-medium text-[var(--tone-failed-text)]">
                {displayedData.failure_alert.failed_runs} failed run
                {displayedData.failure_alert.failed_runs === 1 ? "" : "s"} and{" "}
                {displayedData.failure_alert.failed_nodes} node error
                {displayedData.failure_alert.failed_nodes === 1 ? "" : "s"} in this range
              </div>
              <div className="text-xs text-[var(--tone-failed-text)]/80">
                Review the failures while the logs are fresh.
              </div>
            </div>
          </div>
          <Button asChild variant="outline" size="sm" className="shrink-0">
            <Link prefetch={false} href={failedRunsHref(displayedData.range.from, displayedData.range.to)}>
              View failed runs
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </div>
      ) : null}

      {showSkeleton ? (
        <DashboardSkeleton />
      ) : displayedData ? (
        <>
          <section aria-label="Key metrics" className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            <KpiCard
              label="Total runs"
              value={String(kpis?.total_runs ?? 0)}
              hint={
                (kpis?.marked_succeeded ?? 0) > 0
                  ? `${kpis?.succeeded ?? 0} succeeded · ${kpis?.marked_succeeded ?? 0} marked`
                  : `${kpis?.succeeded ?? 0} succeeded`
              }
              icon={Layers}
              testId="kpi-total-runs"
            />
            <KpiCard
              label="Success rate"
              value={percent(kpis?.success_rate ?? null)}
              hint={
                kpis && kpis.success_rate === null
                  ? "No finished runs in this range"
                  : "Finished runs only"
              }
              icon={CheckCircle2}
              testId="kpi-success-rate"
            />
            <KpiCard
              label="Failed / active issues"
              value={`${kpis?.failed ?? 0} / ${kpis?.active_issues ?? 0}`}
              hint={`${kpis?.failed_nodes ?? 0} node errors`}
              icon={XCircle}
              tone={(kpis?.failed ?? 0) > 0 ? "danger" : "default"}
              testId="kpi-failed"
            />
            <KpiCard
              label="Running / queued"
              value={`${kpis?.running ?? 0} / ${kpis?.queued ?? 0}`}
              hint="Runs in progress right now"
              icon={Play}
              testId="kpi-active"
            />
            <KpiCard
              label="Avg queue delay"
              value={delayText(kpis?.avg_queue_delay_seconds ?? null)}
              hint="Start time minus due time"
              icon={Gauge}
              testId="kpi-delay"
            />
          </section>

          {emptyState ? (
            <section className="mt-5 rounded-xl border border-border bg-card px-5 py-8 text-center shadow-sm">
              <div className="mx-auto grid size-10 place-items-center rounded-full bg-surface-2 text-fg-muted">
                <Layers className="size-5" aria-hidden="true" />
              </div>
              <h2 className="mt-3 text-sm font-semibold text-foreground">{emptyState.title}</h2>
              <p className="mx-auto mt-1 max-w-md text-xs leading-5 text-fg-muted">
                {emptyState.hint}
              </p>
            </section>
          ) : (
            <div className="mt-5 grid gap-5 xl:grid-cols-3">
              <section
                aria-label="Task health matrix"
                className="flex min-w-0 flex-col rounded-xl border border-border bg-card shadow-sm xl:col-span-2"
              >
                <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">Task health</h2>
                    <p className="text-[11px] text-fg-muted">
                      {visibleTasks.length === tasks.length
                        ? `${tasks.length} task${tasks.length === 1 ? "" : "s"} you can view`
                        : `${visibleTasks.length} of ${tasks.length} tasks`}
                    </p>
                  </div>
                  <span className="hidden items-center gap-2 text-[11px] text-fg-muted sm:flex">
                    <DotLegend
                      color="var(--tone-success-dot)"
                      label="Succeeded"
                      testId="legend-succeeded"
                    />
                    <DotLegend
                      color="var(--tone-success-dot)"
                      label="Marked"
                      ring
                      testId="legend-marked"
                    />
                    <DotLegend color="var(--tone-failed-dot)" label="Failed" />
                    <DotLegend color="var(--tone-running-dot)" label="Running" />
                  </span>
                </div>
                <div className="flex flex-col gap-2 border-b border-border px-4 py-2.5 sm:flex-row sm:items-center">
                  <div
                    role="group"
                    aria-label="Task health filter"
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface-2/60 p-0.5"
                  >
                    {(
                      [
                        ["all", "All", health.all],
                        ["issues", "Issues", health.issues],
                        ["healthy", "Healthy", health.healthy],
                      ] as const
                    ).map(([value, label, count]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={healthFilter === value}
                        onClick={() => pickHealthFilter(value)}
                        className={cn(
                          "inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                          healthFilter === value
                            ? "bg-surface text-foreground shadow-sm"
                            : "text-fg-muted hover:text-foreground",
                        )}
                      >
                        {label}
                        <span className="tabular-nums text-fg-muted">{count}</span>
                      </button>
                    ))}
                  </div>
                  <ListSearch
                    label="Search tasks"
                    value={taskSearch}
                    onChange={searchTasks}
                    className="sm:ml-auto sm:w-56"
                  />
                </div>
                {pagedTasks.length === 0 ? (
                  <p className="px-4 py-6 text-sm text-fg-muted">
                    No tasks match this filter.
                  </p>
                ) : (
                  <ul className="divide-y divide-border">
                    {pagedTasks.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        now={now}
                        busy={triggeringId === task.id}
                        schedulerPaused={schedulerPaused}
                        runsHref={dashboardRunsHref(timeSelection, { dagId: task.id })}
                        onRun={() => void openRun(task.id)}
                      />
                    ))}
                  </ul>
                )}
                <ListPager
                  page={safeTaskPage}
                  total={visibleTasks.length}
                  pageSize={taskPageSize}
                  disabled={false}
                  onChange={setTaskPage}
                />
              </section>

              <div className="flex min-w-0 flex-col gap-5">
                <section
                  aria-label="Recent runs and active issues"
                  className="min-w-0 rounded-xl border border-border bg-card shadow-sm"
                >
                  <div className="border-b border-border px-4 py-3">
                    <h2 className="text-sm font-semibold text-foreground">
                      Recent runs &amp; active issues
                    </h2>
                    <p className="text-[11px] text-fg-muted">
                      Failed runs in range, plus everything still running or queued
                    </p>
                  </div>
                  {issues.length === 0 ? (
                    <div className="flex items-center gap-2 px-4 py-6 text-sm text-fg-muted">
                      <CheckCircle2 className="size-4 text-[var(--tone-success-dot)]" aria-hidden="true" />
                      Nothing needs attention in this range.
                    </div>
                  ) : (
                    <ul className="divide-y divide-border">
                      {issues.map((issue) => (
                        <IssueItem
                          key={issue.run_id}
                          issue={issue}
                          now={now}
                          clearHref={dashboardRunsHref(timeSelection, {
                            dagId: issue.dag_id,
                            nodeRuns: true,
                          })}
                        />
                      ))}
                    </ul>
                  )}
                </section>

                {displayedData.system_health ? (
                  <SystemHealthCard health={displayedData.system_health} now={now} />
                ) : null}
              </div>
            </div>
          )}
        </>
      ) : null}

      {modal}
    </>
  );
}

function useTaskHealthPageSize(): number {
  const [size, setSize] = useState(() =>
    typeof window === "undefined" ? taskHealthPageSize(800) : taskHealthPageSize(window.innerHeight),
  );

  useEffect(() => {
    function onResize() {
      setSize(taskHealthPageSize(window.innerHeight));
    }
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return size;
}

function KpiCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "default",
  testId,
}: {
  label: string;
  value: string;
  hint: string;
  icon: typeof Layers;
  tone?: "default" | "danger";
  testId: string;
}) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "rounded-xl border bg-card px-4 py-3 shadow-sm",
        tone === "danger" ? "border-[var(--tone-failed-border)]" : "border-border",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium tracking-wide text-fg-muted">{label}</span>
        <Icon
          className={cn(
            "size-4 shrink-0",
            tone === "danger" ? "text-[var(--tone-failed-dot)]" : "text-fg-muted",
          )}
          aria-hidden="true"
        />
      </div>
      <div className="mt-1.5 text-2xl font-semibold tabular-nums tracking-tight text-foreground">
        {value}
      </div>
      <div className="mt-0.5 truncate text-[11px] text-fg-muted">{hint}</div>
    </div>
  );
}

function DotLegend({
  color,
  label,
  ring = false,
  testId,
}: {
  color: string;
  label: string;
  ring?: boolean;
  testId?: string;
}) {
  return (
    <span data-testid={testId} className="inline-flex items-center gap-1">
      <span
        aria-hidden="true"
        data-ring={ring ? "true" : undefined}
        className="size-1.5 rounded-full"
        style={{
          backgroundColor: color,
          boxShadow: ring ? "0 0 0 2px var(--tone-warning-dot)" : undefined,
        }}
      />
      {label}
    </span>
  );
}

function TaskRow({
  task,
  now,
  busy,
  schedulerPaused,
  runsHref,
  onRun,
}: {
  task: DashboardTask;
  now: number;
  busy: boolean;
  schedulerPaused: boolean;
  runsHref: string;
  onRun: () => void;
}) {
  const canTrigger =
    task.published &&
    task.is_enabled !== false &&
    hasTaskPermission(task.permissions, "task.trigger");
  const canDesign = hasTaskPermission(task.permissions, "task.edit");
  const lastRun = task.last_run;

  return (
    <li data-testid="dashboard-task" className="px-4 py-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Link
              href={`/tasks/${task.id}`}
              className="truncate text-sm font-medium text-foreground underline-offset-4 hover:underline"
            >
              {task.name}
            </Link>
            {task.folder_name ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-px text-[10px] text-fg-secondary">
                {task.folder_name}
              </span>
            ) : null}
            {task.is_enabled === false ? (
              <span
                data-testid="dashboard-task-disabled"
                className="rounded-full border border-border bg-surface-2 px-2 py-px text-[10px] font-medium text-fg-muted"
              >
                Disabled
              </span>
            ) : null}
            {!task.published ? (
              <span className="rounded-full border border-border bg-surface-2 px-2 py-px text-[10px] text-fg-muted">
                Not published
              </span>
            ) : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-muted">
            <span className="inline-flex items-center gap-1.5">
              <Clock3 className="size-3" aria-hidden="true" />
              <span title={timestampTitle(lastRun?.finished_at ?? lastRun?.started_at, now)}>
                {lastRun ? formatMacauCompact(lastRun.finished_at ?? lastRun.started_at) : "Never run"}
              </span>
            </span>
            <span>
              {percent(task.success_rate)}{" "}
              {(task.marked_succeeded ?? 0) > 0 ? (
                <span
                  data-testid="dashboard-task-marked"
                  title={`${task.marked_succeeded} manually marked success in this range`}
                >
                  · {task.marked_succeeded} marked{" "}
                </span>
              ) : null}
              <span className="text-fg-muted/70">({task.runs_in_range} in range)</span>
            </span>
            <span
              className={cn(
                "inline-flex flex-wrap items-center gap-1.5",
                task.schedule_enabled && (schedulerPaused ? "text-fg-muted" : "text-fg-secondary"),
              )}
            >
              <span>{scheduleLabel(task)}</span>
              {schedulerPaused && task.schedule_enabled && task.schedule_next_run_at ? (
                <span
                  data-testid="dashboard-task-paused"
                  title="Scheduler paused for maintenance"
                  className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                >
                  Paused
                </span>
              ) : null}
            </span>
            {lastRun ? (
              <span className="inline-flex items-center gap-1.5">
                <StatusTag status={lastRun.status} manual={runMiniManualMarks(lastRun)} />
                <span>last run {lastRun.id} · {formatRelativeTime(lastRun.finished_at ?? lastRun.started_at, now)}</span>
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div
            className="flex items-center gap-1"
            aria-label={`${task.recent_runs.length} recent runs of ${task.name}`}
          >
            {task.recent_runs.length === 0 ? (
              <span className="text-[11px] text-fg-muted">No runs</span>
            ) : (
              [...task.recent_runs].reverse().map((run) => {
                const manual = runMiniManualMarks(run);
                const marked = run.status === "success" && manual?.is_marked_success === true;
                const markedSummary = marked ? markedRunSummary(manual) : null;
                return (
                  <Link
                    key={run.id}
                    href={`/runs/${run.id}`}
                    data-marked-success={marked ? "true" : undefined}
                    title={
                      marked
                        ? `#${run.id} · Succeeded (${markedSummary})`
                        : `Run ${run.id} · ${run.status} · ${formatInMacau(run.finished_at ?? run.started_at)}`
                    }
                    aria-label={
                      marked
                        ? `Run ${run.id} Succeeded (${markedSummary})`
                        : `Run ${run.id} ${run.status}`
                    }
                    className="block rounded-full outline-none transition-transform hover:scale-125 focus-visible:ring-2 focus-visible:ring-ring/60"
                    style={{
                      width: 8,
                      height: 8,
                      backgroundColor: DOT_COLOR[run.status] ?? "var(--tone-queued-dot)",
                      opacity: run.status === "success" && !marked ? 0.7 : 1,
                      boxShadow: marked ? "0 0 0 2px var(--tone-warning-dot)" : undefined,
                    }}
                  />
                );
              })
            )}
          </div>
          <div className="ml-1 flex items-center gap-1">
            {canTrigger ? (
              <Button size="sm" variant="outline" onClick={onRun} disabled={busy}>
                {busy ? (
                  <Loader2 className="animate-spin" aria-hidden="true" />
                ) : (
                  <Play aria-hidden="true" />
                )}
                Run
              </Button>
            ) : null}
            {canDesign ? (
              <Button asChild size="sm" variant="ghost">
                <Link href={`/tasks?task=${task.id}&tab=design`}>Design</Link>
              </Button>
            ) : null}
            <Button asChild size="sm" variant="ghost">
              <Link href={runsHref} aria-label={`Runs for ${task.name}`}>
                Runs
                <ChevronRight aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>
      </div>
    </li>
  );
}

function IssueItem({
  issue,
  now,
  clearHref,
}: {
  issue: IssueRow;
  now: number;
  clearHref: string;
}) {
  const summary = runErrorText(issue);
  return (
    <li data-testid="dashboard-issue" className="px-4 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <StatusTag status={issue.status} />
            <Link
              href={`/runs/${issue.run_id}`}
              className="truncate text-sm font-medium text-foreground underline-offset-4 hover:underline"
            >
              {issue.dag_name}
            </Link>
            <span className="text-[11px] text-fg-muted">{issue.run_id}</span>
          </div>
          <div className="mt-1 text-[11px] text-fg-muted">
            {formatMacauCompact(issue.started_at ?? issue.created_at)}
            {issue.queue_delay_ms !== null && queueDelayLabel(issue.queue_delay_ms) ? (
              <span className="ml-1.5 text-[var(--tone-cancelled-text)]">
                {queueDelayLabel(issue.queue_delay_ms)}
              </span>
            ) : null}
            {issue.triggered_by ? ` · by ${issue.triggered_by}` : ""}
          </div>
          {summary ? (
            <div className="mt-1 flex items-start gap-1.5 text-xs text-[var(--tone-failed-text)]">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>
                {summary}
                {issue.failed_nodes > 1 ? ` · ${issue.failed_nodes} failed nodes` : ""}
              </span>
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button asChild size="sm" variant="ghost">
            <Link href={`/runs/${issue.run_id}`} aria-label={`Open run ${issue.run_id}`}>
              Open
            </Link>
          </Button>
          {issue.can_clear ? (
            <Button asChild size="sm" variant="outline">
              <Link
                href={clearHref}
                aria-label={`Clear nodes for ${issue.dag_name}`}
              >
                Clear
              </Link>
            </Button>
          ) : null}
        </div>
      </div>
      <span className="sr-only">{formatRelativeTime(issue.finished_at ?? issue.started_at, now)}</span>
    </li>
  );
}

function SystemHealthCard({ health, now }: { health: SystemHealth; now: number }) {
  const oracleStatus = readOracleDriverStatus(health);
  const workerOracleLabel = oracleStatus
    ? oracleDriverWorkerLabel(oracleStatus.workerMode, oracleStatus.workerModes)
    : null;
  return (
    <section
      data-testid="system-health"
      aria-label="System health"
      className="min-w-0 rounded-xl border border-border bg-card shadow-sm"
    >
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <ServerCog className="size-4 text-fg-muted" aria-hidden="true" />
        <div>
          <h2 className="text-sm font-semibold text-foreground">System health</h2>
          <p className="text-[11px] text-fg-muted">Global admin only</p>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-3 px-4 py-3">
        <Metric label="Queue depth" value={String(health.queue_depth)} />
        <Metric label="Running runs" value={String(health.running_runs)} />
        <Metric label="Running nodes" value={String(health.running_nodes)} />
        <Metric
          label="Last heartbeat"
          value={
            health.last_worker_heartbeat_at
              ? formatRelativeTime(health.last_worker_heartbeat_at, now)
              : "—"
          }
        />
        {oracleStatus ? (
          <div className="col-span-2 flex items-center justify-between gap-3 border-t border-border/60 pt-2.5">
            <dt className="text-[10px] tracking-wide text-fg-muted">Oracle driver</dt>
            <dd className="text-sm font-semibold tabular-nums text-foreground">
              API {oracleDriverModeLabel(oracleStatus.mode)}
              {workerOracleLabel ? ` · Worker ${workerOracleLabel}` : ""}
            </dd>
          </div>
        ) : null}
      </dl>
      {oracleStatus?.mismatch ? (
        <div
          role="alert"
          data-testid="oracle-driver-mismatch"
          className="mx-4 mb-2 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {oracleDriverMismatchMessage(
              oracleStatus.mode,
              oracleStatus.workerMode,
              oracleStatus.workerModes,
            )}
          </span>
        </div>
      ) : null}
      <div className="border-t border-border px-4 py-2.5 text-[11px] text-fg-muted">
        {health.stale_runs > 0 ? (
          <span className="inline-flex items-center gap-1.5 text-[var(--tone-failed-text)]">
            <TriangleAlert className="size-3.5" aria-hidden="true" />
            {systemHealthFooter(health)}
          </span>
        ) : (
          systemHealthFooter(health)
        )}
      </div>
    </section>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[10px] tracking-wide text-fg-muted">{label}</dt>
      <dd className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">{value}</dd>
    </div>
  );
}

function DashboardSkeleton() {
  return (
    <div aria-label="Loading dashboard" className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {Array.from({ length: 5 }).map((_, index) => (
          <Skeleton key={index} className="h-24 rounded-xl" />
        ))}
      </div>
      <div className="grid gap-5 xl:grid-cols-3">
        <Skeleton className="h-72 rounded-xl xl:col-span-2" />
        <Skeleton className="h-72 rounded-xl" />
      </div>
    </div>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) return detail;
  }
  return `Request failed (${status})`;
}
