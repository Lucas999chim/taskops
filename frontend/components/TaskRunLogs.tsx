"use client";

import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { AttemptLog } from "@/components/AttemptLog";
import { StatusTag } from "@/components/StatusTag";
import { App, Select } from "@/components/ui/kit";
import { copyText } from "@/lib/clipboard";
import { formatDurationMs, formatInMacau } from "@/lib/runDisplay";
import {
  filterSegments,
  mergeCollapsedState,
  segmentsAsText,
  summarizeSegments,
  type RunLogNode,
  type RunLogs,
} from "@/lib/taskWorkspace";
import { usePinnedLogScroll } from "@/lib/usePinnedLogScroll";
import { cn } from "@/lib/utils";

export function TaskRunLogs({
  runId,
  logs,
  loading,
  error,
  onRefresh,
}: {
  runId: number | null;
  logs: RunLogs | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const { message } = App.useApp();
  const [nodeFilter, setNodeFilter] = useState("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const bodyRef = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => logs?.nodes ?? [], [logs]);
  const activeFilter =
    nodeFilter !== "all" && nodes.some((node) => node.node_id === nodeFilter)
      ? nodeFilter
      : "all";
  const visible = filterSegments(nodes, activeFilter);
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
      className="overflow-hidden rounded-xl border border-border bg-[#0b0f19] shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-white/10 px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300">
          <Terminal className="size-3.5" aria-hidden="true" />
          Log console
        </span>
        {runId !== null ? (
          <span className="font-mono text-[11px] tabular-nums text-zinc-500">run #{runId}</span>
        ) : null}
        {logs ? <StatusTag status={logs.status} /> : null}
        {logs ? (
          <span className="text-[11px] tabular-nums text-zinc-500">
            {summary.nodes} nodes · {summary.failed} failed
            {summary.active > 0 ? ` · ${summary.active} active` : ""}
            {summary.omitted > 0 ? ` · ${summary.omitted} omitted` : ""}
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
            className="h-7 border-white/15 bg-white/5 text-xs text-zinc-200"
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
            <a
              href={`/runs/${runId}`}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-2.5 text-xs font-medium text-zinc-200 outline-none transition-colors hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/40"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Open DAG view
            </a>
          ) : null}
          <ConsoleButton label="Refresh logs" onClick={onRefresh} disabled={runId === null || loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
          </ConsoleButton>
        </div>
      </div>

      <div
        ref={bodyRef}
        onScroll={onScroll}
        className="max-h-[380px] min-h-[180px] overflow-auto px-3 py-2"
        tabIndex={0}
      >
        {summary.omitted > 0 ? (
          <p
            role="status"
            data-testid="log-omitted"
            className="mb-2 rounded-md border border-amber-400/30 bg-amber-400/10 px-2.5 py-2 text-[11px] leading-5 text-amber-200"
          >
            This console reached its 8 MiB total log limit. {summary.omitted} node segment
            {summary.omitted === 1 ? " was" : "s were"} omitted; open the DAG view to download the
            full log.
          </p>
        ) : null}
        {runId === null ? (
          <p className="px-1 py-10 text-center text-xs text-zinc-500">
            Run the task, or pick a run in History, to stream its node logs here.
          </p>
        ) : loading && !logs ? (
          <p className="inline-flex items-center gap-2 px-1 py-10 text-xs text-zinc-400">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Loading logs
          </p>
        ) : error ? (
          <div className="px-1 py-8 text-center text-xs text-red-300" role="alert">
            <p>{error}</p>
            <button
              type="button"
              onClick={onRefresh}
              className="mt-2 rounded border border-white/15 px-2 py-1 text-zinc-200 hover:bg-white/10"
            >
              Retry
            </button>
          </div>
        ) : visible.length === 0 ? (
          <p className="px-1 py-10 text-center text-xs text-zinc-500">No node segments yet.</p>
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
              />
            ))}
          </div>
        )}
      </div>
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
      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-2 text-xs font-medium text-zinc-200 outline-none transition-colors hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/40 disabled:pointer-events-none disabled:opacity-40"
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
}: {
  node: RunLogNode;
  open: boolean;
  onToggle: () => void;
}) {
  const failed = node.status === "failed";
  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border",
        failed ? "border-red-500/40 bg-red-500/5" : "border-white/10 bg-white/[0.02]",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs outline-none transition-colors hover:bg-white/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/30",
          failed ? "text-red-300" : "text-zinc-200",
        )}
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="font-mono text-[11px] text-zinc-500">[{node.operator_type ?? "node"}]</span>
        <span className="truncate font-medium">{node.label}</span>
        <span className="text-zinc-600">·</span>
        <span className={failed ? "text-red-300" : "text-zinc-400"}>{node.status}</span>
        <span className="text-zinc-600">·</span>
        <span className="tabular-nums text-zinc-400">
          {node.status === "running"
            ? "running"
            : formatDurationMs(node.duration_ms)}
        </span>
        {node.attempt_number !== null && (node.retry_index ?? 0) > 0 ? (
          <span className="rounded bg-white/10 px-1 text-[10px] text-zinc-300">
            retry {(node.retry_index ?? 0) + 1}
          </span>
        ) : null}
        {node.error ? (
          <span className="ml-auto max-w-[45%] truncate text-[11px] text-red-300">{node.error}</span>
        ) : null}
      </button>
      {open ? (
        <div className="border-t border-white/10 px-2.5 py-2">
          {node.log_omitted ? (
            <p className="mb-1 text-[11px] text-amber-300">
              Log omitted: this response reached the 8 MiB console limit. Open the DAG view to
              download the full log.
            </p>
          ) : node.log_truncated ? (
            <p className="mb-1 text-[11px] text-amber-300">
              Older lines were truncated. Open the DAG view to download the full log.
            </p>
          ) : null}
          {node.log ? (
            <div className="overflow-x-auto">
              <AttemptLog text={node.log} terminal />
            </div>
          ) : node.log_omitted ? null : (
            <p className="py-2 text-[11px] text-zinc-500">
              {node.status === "pending" ? "Waiting for this node to start." : "No output yet."}
            </p>
          )}
          <p className="mt-1 text-[10px] text-zinc-600">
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
