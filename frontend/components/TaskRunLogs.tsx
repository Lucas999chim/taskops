"use client";

import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Paperclip,
  Terminal,
} from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { AttemptLog } from "@/components/AttemptLog";
import { LogSearchBar } from "@/components/LogSearchBar";
import {
  artifactDownloadUrl,
  formatArtifactSize,
  type RunArtifact,
} from "@/components/RunArtifactsPanel";
import { StatusTag } from "@/components/StatusTag";
import { App, Select } from "@/components/ui/kit";
import { copyText } from "@/lib/clipboard";
import {
  collectLogLines,
  scrollLogTarget,
  type LogMatch,
} from "@/lib/logSearch";
import { formatDurationMs, formatInMacau } from "@/lib/runDisplay";
import {
  filterSegments,
  mergeCollapsedState,
  segmentsAsText,
  summarizeSegments,
  type RunLogNode,
  type RunLogs,
} from "@/lib/taskWorkspace";
import { useLogSearch, type LogSearchTarget } from "@/lib/useLogSearch";
import { usePinnedLogScroll } from "@/lib/usePinnedLogScroll";
import { cn } from "@/lib/utils";

type LogScrollTarget =
  | { kind: "match"; nodeId: string; lineIndex: number; matchIndex: number }
  | { kind: "error"; nodeId: string; lineIndex: number };

type NodeLogHighlight = {
  matches: readonly LogMatch[];
  activeMatchIndex: number | null;
  errorsOnly: boolean;
  activeErrorLine: number | null;
};

export function TaskRunLogs({
  runId,
  logs,
  loading,
  error,
  onRetry,
  artifacts = [],
  artifactsTruncated = false,
}: {
  runId: number | null;
  logs: RunLogs | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  artifacts?: RunArtifact[];
  artifactsTruncated?: boolean;
}) {
  const { message } = App.useApp();
  const [nodeFilter, setNodeFilter] = useState("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [scrollTarget, setScrollTarget] = useState<LogScrollTarget | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => logs?.nodes ?? [], [logs]);
  const activeFilter =
    nodeFilter !== "all" && nodes.some((node) => node.node_id === nodeFilter)
      ? nodeFilter
      : "all";
  const visible = useMemo(
    () => filterSegments(nodes, activeFilter),
    [nodes, activeFilter],
  );
  const lines = useMemo(() => collectLogLines(visible), [visible]);
  const handleSearchNavigate = useCallback((target: LogSearchTarget) => {
    const nodeId =
      target.kind === "match" ? target.match.nodeId : target.line.nodeId;
    setCollapsed((current) =>
      current[nodeId] === false ? current : { ...current, [nodeId]: false },
    );
    setScrollTarget(
      target.kind === "match"
        ? {
            kind: "match",
            nodeId: target.match.nodeId,
            lineIndex: target.match.lineIndex,
            matchIndex: target.match.index,
          }
        : {
            kind: "error",
            nodeId: target.line.nodeId,
            lineIndex: target.line.lineIndex,
          },
    );
  }, []);
  const search = useLogSearch({ lines, onNavigate: handleSearchNavigate });
  const matchesByNode = useMemo(() => {
    const grouped = new Map<string, LogMatch[]>();
    for (const match of search.matches) {
      const list = grouped.get(match.nodeId);
      if (list) list.push(match);
      else grouped.set(match.nodeId, [match]);
    }
    return grouped;
  }, [search.matches]);
  const summary = summarizeSegments(nodes);
  const signature = `${logs?.updated_at ?? ""}:${activeFilter}:${visible.map((node) => node.log.length).join(",")}`;
  const onScroll = usePinnedLogScroll(bodyRef, signature, runId);

  useEffect(() => {
    if (!logs) return;
    const timer = window.setTimeout(() => {
      setCollapsed((current) => mergeCollapsedState(current, logs.nodes));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [logs]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body || scrollTarget === null) return;
    let element: Element | null = null;
    if (scrollTarget.kind === "match") {
      for (const candidate of body.querySelectorAll("[data-log-match]")) {
        if (
          candidate.getAttribute("data-log-match") ===
          String(scrollTarget.matchIndex)
        ) {
          element = candidate;
          break;
        }
      }
    }
    if (!element) {
      const key = `${scrollTarget.nodeId}:${scrollTarget.lineIndex}`;
      for (const candidate of body.querySelectorAll("[data-log-line]")) {
        if (candidate.getAttribute("data-log-line") === key) {
          element = candidate;
          break;
        }
      }
    }
    scrollLogTarget(body, element);
  }, [scrollTarget]);

  function handleToggleErrorsOnly() {
    if (!search.errorsOnly) {
      const errorNodes = new Set(
        lines.filter((line) => line.isError).map((line) => line.nodeId),
      );
      if (errorNodes.size > 0) {
        setCollapsed((current) => {
          let changed = false;
          const next = { ...current };
          for (const nodeId of errorNodes) {
            if (next[nodeId] !== false) {
              next[nodeId] = false;
              changed = true;
            }
          }
          return changed ? next : current;
        });
      }
    }
    search.toggleErrorsOnly();
  }

  async function copyAll() {
    const copied = await copyText(segmentsAsText(visible));
    if (copied) message.success("Logs copied");
    else message.error("Could not copy logs");
  }

  function downloadAll() {
    if (visible.length === 0) return;
    const text = segmentsAsText(visible);
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `run-${runId ?? "logs"}.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <section
      aria-label="Run log console"
      className="flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-fg-secondary">
          <Terminal className="size-3.5" aria-hidden="true" />
          Log console
        </span>
        {runId !== null ? (
          <span className="text-[11px] font-medium tabular-nums text-foreground">
            Run {runId}
          </span>
        ) : null}
        {logs ? <StatusTag status={logs.status} /> : null}
        {logs && logs.version !== null ? (
          <span className="text-[11px] tabular-nums text-fg-muted">v{logs.version}</span>
        ) : null}
        {logs ? (
          <span className="text-[11px] tabular-nums text-fg-muted">
            {summary.nodes} nodes · {summary.failed} failed
            {summary.active > 0 ? ` · ${summary.active} active` : ""}
            {summary.omitted > 0 ? ` · ${summary.omitted} omitted` : ""}
          </span>
        ) : null}
        {logs ? (
          <span className="text-[11px] tabular-nums text-fg-muted">
            Started {formatInMacau(logs.started_at)} · Duration{" "}
            {formatDurationMs(durationBetween(logs.started_at, logs.finished_at))}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Select<string>
            aria-label="Node filter"
            value={activeFilter}
            onChange={(value) => setNodeFilter(value ?? "all")}
            options={[
              { value: "all", label: "All nodes" },
              ...nodes.map((node) => ({
                value: node.node_id,
                label: `${node.label} (${node.node_id})`,
              })),
            ]}
            style={{ width: 190 }}
            className="h-7 border-border bg-surface-2 text-xs text-fg-secondary"
          />
          <ConsoleButton
            label="Expand all"
            onClick={() => setCollapsed(Object.fromEntries(nodes.map((node) => [node.node_id, false])))}
            disabled={nodes.length === 0}
          />
          <ConsoleButton
            label="Collapse all"
            onClick={() => setCollapsed(Object.fromEntries(nodes.map((node) => [node.node_id, true])))}
            disabled={nodes.length === 0}
          />
          <ConsoleButton label="Copy" onClick={() => void copyAll()} disabled={visible.length === 0}>
            <Copy className="size-3.5" aria-hidden="true" />
          </ConsoleButton>
          <ConsoleButton label="Download" onClick={downloadAll} disabled={visible.length === 0}>
            <Download className="size-3.5" aria-hidden="true" />
          </ConsoleButton>
          {runId !== null ? (
            <Link
              href={`/runs/${runId}`}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2.5 text-xs font-medium text-fg-secondary outline-none transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Open DAG view
            </Link>
          ) : null}
        </div>
      </div>

      <div className="border-b border-border px-3 py-1.5">
        <LogSearchBar
          query={search.query}
          onQueryChange={search.setQuery}
          total={search.matches.length}
          activeIndex={search.activeIndex}
          onPrev={() => search.navigate(-1)}
          onNext={() => search.navigate(1)}
          errorsOnly={search.errorsOnly}
          onToggleErrorsOnly={handleToggleErrorsOnly}
          errorCount={search.errorCount}
          onNextError={search.nextError}
          disabled={!logs || visible.length === 0}
        />
      </div>

      <div
        ref={bodyRef}
        onScroll={onScroll}
        className="min-h-[180px] max-h-[calc(100dvh-30rem)] flex-1 overflow-auto px-3 py-2"
        tabIndex={0}
      >
        {summary.omitted > 0 ? (
          <p
            role="status"
            data-testid="log-omitted"
            className="mb-2 rounded-md border border-[var(--tone-cancelled-border)] bg-[var(--tone-cancelled-bg)] px-2.5 py-2 text-[11px] leading-5 text-[var(--tone-cancelled-text)]"
          >
            This console reached its 8 MiB total log limit. {summary.omitted} node segment
            {summary.omitted === 1 ? " was" : "s were"} omitted; open the DAG view to download the
            full log.
          </p>
        ) : null}
        {runId === null ? (
          <p className="px-1 py-10 text-center text-xs text-fg-muted">
            Run the task, or pick a run in History, to stream its node logs here.
          </p>
        ) : loading && !logs ? (
          <p className="inline-flex items-center gap-2 px-1 py-10 text-xs text-fg-secondary">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Loading logs
          </p>
        ) : error ? (
          <div className="px-1 py-8 text-center text-xs text-destructive" role="alert">
            <p>{error}</p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 rounded border border-border px-2 py-1 text-fg-secondary hover:bg-surface"
            >
              Retry
            </button>
          </div>
        ) : visible.length === 0 ? (
          <p className="px-1 py-10 text-center text-xs text-fg-muted">No node segments yet.</p>
        ) : (
          <div className="space-y-1">
            {visible.map((node) => (
              <NodeSegment
                key={node.node_id}
                node={node}
                open={collapsed[node.node_id] !== true}
                onToggle={() =>
                  setCollapsed((current) => ({
                    ...current,
                    [node.node_id]: current[node.node_id] !== true,
                  }))
                }
                highlight={{
                  matches: matchesByNode.get(node.node_id) ?? [],
                  activeMatchIndex: search.activeIndex,
                  errorsOnly: search.errorsOnly,
                  activeErrorLine:
                    search.activeErrorLine?.nodeId === node.node_id
                      ? search.activeErrorLine.lineIndex
                      : null,
                }}
              />
            ))}
          </div>
        )}
      </div>
      {runId !== null && artifacts.length > 0 ? (
        <div
          data-testid="console-artifacts-bar"
          className="flex flex-wrap items-center gap-2 border-t border-border bg-surface-2/40 px-3 py-2"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-fg-secondary">
            <Paperclip className="size-3.5" aria-hidden="true" />
            Run Artifacts
          </span>
          <span className="text-[11px] tabular-nums text-fg-muted">
            {artifacts.length}
            {artifactsTruncated ? "+" : ""}
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {artifacts.map((artifact) => {
              const displayName =
                artifact.path !== artifact.name ? artifact.path : artifact.name;
              return (
                <a
                  key={artifact.path}
                  href={artifactDownloadUrl(runId, artifact.path)}
                  download={artifact.name}
                  data-testid="console-artifact-link"
                  aria-label={`Download ${artifact.path}`}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  <span className="max-w-[260px] truncate" title={artifact.path}>
                    {displayName}
                  </span>
                  <span className="shrink-0 text-[11px] font-normal tabular-nums text-fg-muted">
                    {formatArtifactSize(artifact.size_bytes)}
                  </span>
                  <Download className="size-3 shrink-0 text-fg-secondary" aria-hidden="true" />
                </a>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function ConsoleButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2 text-xs font-medium text-fg-secondary outline-none transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-40"
    >
      {children ?? label}
      {children ? <span className="sr-only">{label}</span> : null}
    </button>
  );
}

function NodeSegment({
  node,
  open,
  onToggle,
  highlight,
}: {
  node: RunLogNode;
  open: boolean;
  onToggle: () => void;
  highlight: NodeLogHighlight;
}) {
  const failed = node.status === "failed";
  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border",
        failed ? "border-destructive/40 bg-destructive/5" : "border-border bg-surface-2/50",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
          failed ? "text-destructive" : "text-fg-secondary",
        )}
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="font-mono text-[11px] text-fg-muted">[{node.operator_type ?? "node"}]</span>
        <span className="truncate font-medium">{node.label}</span>
        <span className="text-fg-muted">·</span>
        <span className={failed ? "text-destructive" : "text-fg-secondary"}>{node.status}</span>
        <span className="text-fg-muted">·</span>
        <span className="tabular-nums text-fg-secondary">
          {node.status === "running"
            ? "running"
            : formatDurationMs(node.duration_ms)}
        </span>
        {node.attempt_number !== null && (node.retry_index ?? 0) > 0 ? (
          <span className="rounded bg-surface-2 px-1 text-[10px] text-fg-secondary">
            retry {(node.retry_index ?? 0) + 1}
          </span>
        ) : null}
        {node.error ? (
          <span className="ml-auto max-w-[45%] truncate text-[11px] text-destructive">{node.error}</span>
        ) : null}
      </button>
      {open ? (
        <div className="border-t border-border px-2.5 py-2">
          {node.log_omitted ? (
            <p className="mb-1 text-[11px] text-[var(--tone-cancelled-text)]">
              Log omitted: this response reached the 8 MiB console limit. Open the DAG view to
              download the full log.
            </p>
          ) : node.log_truncated ? (
            <p className="mb-1 text-[11px] text-[var(--tone-cancelled-text)]">
              Older lines were truncated. Open the DAG view to download the full log.
            </p>
          ) : null}
          {node.log ? (
            <div className="overflow-x-auto">
              <AttemptLog
                text={node.log}
                matches={highlight.matches}
                activeMatchIndex={highlight.activeMatchIndex}
                errorsOnly={highlight.errorsOnly}
                activeErrorLine={highlight.activeErrorLine}
                lineKeyPrefix={node.node_id}
              />
            </div>
          ) : node.log_omitted ? null : (
            <p className="py-2 text-[11px] text-fg-muted">
              {node.status === "pending" ? "Waiting for this node to start." : "No output yet."}
            </p>
          )}
          <p className="mt-1 text-[10px] text-fg-muted">
            {node.started_at
              ? `Started ${formatInMacau(node.started_at)}`
              : "Not started"}
            {node.finished_at ? ` · Finished ${formatInMacau(node.finished_at)}` : ""}
            {node.attempt_number !== null ? ` · attempt ${node.attempt_number}` : ""}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function durationBetween(start: string | null, end: string | null): number | null {
  if (!start || !end) return null;
  const started = Date.parse(start);
  const finished = Date.parse(end);
  if (Number.isNaN(started) || Number.isNaN(finished)) return null;
  return Math.max(0, finished - started);
}
