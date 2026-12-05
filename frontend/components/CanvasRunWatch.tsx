"use client";

import { AttemptLog } from "@/components/AttemptLog";
import { XcomPanel } from "@/components/XcomPanel";
import { EmptyHint } from "@/components/EmptyHint";
import { apiFetch } from "@/lib/api";
import {
  attemptIdForNode,
  canvasTone,
  snapshotNodeLabel,
  connectionWaitTag,
  nodeAttemptStatus,
  readConnectionWait,
  type AttemptContext,
  type AttemptRef,
  type CanvasTone,
} from "@/lib/attemptStatus";
import { parseDefinition } from "@/lib/dagDefinition";
import { usePinnedLogScroll } from "@/lib/usePinnedLogScroll";
import { DownloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Drawer, Empty, Space, Tag, Typography } from "antd";
import Link from "next/link";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

type WatchedAttempt = AttemptRef & {
  operator: string | null;
  started_at?: string | null;
  finished_at?: string | null;
};

type WatchedRun = {
  id: number;
  status: string;
  dry_run: boolean;
  try_node_id: string | null;
  definition: unknown;
  attempts: WatchedAttempt[];
};

type CanvasRunValue = {
  runId: number | null;
  marks: ReadonlyMap<string, CanvasTone>;
  openNode: (nodeId: string) => void;
  run: WatchedRun | null;
  error: string | null;
  retry: () => void;
};

const CanvasRunContext = createContext<CanvasRunValue | null>(null);

export function useCanvasRun(): CanvasRunValue | null {
  return useContext(CanvasRunContext);
}

export function CanvasRunProvider({
  runId,
  children,
}: {
  runId: number | null;
  children: ReactNode;
}) {
  const { message } = App.useApp();
  const [run, setRun] = useState<WatchedRun | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [logAttemptId, setLogAttemptId] = useState<number | null>(null);
  const [logNodeId, setLogNodeId] = useState<string | null>(null);
  const [logText, setLogText] = useState("");
  const [logOffset, setLogOffset] = useState(0);
  const [logEof, setLogEof] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const attemptsRef = useRef<WatchedAttempt[]>([]);
  const logAttemptRef = useRef<number | null>(null);
  const logNodeRef = useRef<string | null>(null);
  const logBodyRef = useRef<HTMLDivElement>(null);
  const onLogScroll = usePinnedLogScroll(logBodyRef, logText, logAttemptId);

  useEffect(() => {
    attemptsRef.current = run?.attempts ?? [];
  }, [run]);

  useEffect(() => {
    if (runId === null) return;
    let stopped = false;
    let timer = 0;
    const controller = new AbortController();

    async function load() {
      try {
        const response = await apiFetch(`/runs/${runId}`, { signal: controller.signal });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setRun(null);
          setLoadError(explainFailure(body, response.status));
          return;
        }
        const next = readRun(body);
        if (!next) {
          setRun(null);
          setLoadError("Run response has an unexpected format");
          return;
        }
        setRun(next);
        setLoadError(null);
        if (next.status === "queued" || next.status === "running") {
          timer = window.setTimeout(() => {
            if (!stopped) void load();
          }, 1000);
        }
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setRun(null);
        setLoadError(error instanceof Error ? error.message : "Request failed");
      }
    }

    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [runId, reloadToken]);

  useEffect(() => {
    if (logAttemptId === null || runId === null) return;
    const attemptId = logAttemptId;
    let stopped = false;
    let timer = 0;
    let offset = 0;
    let text = "";
    const controller = new AbortController();

    async function pull() {
      try {
        const response = await apiFetch(`/runs/${runId}/attempts/${attemptId}/log?offset=${offset}`, {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setLogError(explainFailure(body, response.status));
          setLogLoading(false);
          return;
        }
        const chunk = parseLogChunk(body);
        if (!chunk) {
          setLogError("Log response has an unexpected format");
          setLogLoading(false);
          return;
        }
        const advanced = chunk.nextOffset > offset;
        text += chunk.content;
        offset = chunk.nextOffset;
        setLogText(text);
        setLogOffset(offset);
        setLogEof(chunk.eof);
        setLogError(null);
        setLogLoading(false);
        const row = attemptsRef.current.find((item) => item.id === attemptId);
        const live = row === undefined || row.status === "queued" || row.status === "running";
        if (stopped) return;
        if (!chunk.eof && advanced && chunk.content.length > 0) {
          timer = window.setTimeout(() => void pull(), 0);
          return;
        }
        if (!chunk.eof || live) {
          timer = window.setTimeout(() => void pull(), 1000);
        }
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setLogError(error instanceof Error ? error.message : "Request failed");
        setLogLoading(false);
      }
    }

    void pull();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [logAttemptId, runId]);

  const marks = useMemo(() => marksFor(run), [run]);

  const openLog = useCallback((context: AttemptContext) => {
    if (!run || context.nodeId === "") return;
    const inRun = parseDefinition(run.definition).nodes.some((node) => node.id === context.nodeId);
    if (!inRun) return;
    if (logAttemptRef.current === context.attemptId && logNodeRef.current === context.nodeId) {
      setDrawerOpen(true);
      return;
    }
    logAttemptRef.current = context.attemptId;
    logNodeRef.current = context.nodeId;
    setLogNodeId(context.nodeId);
    setLogText("");
    setLogOffset(0);
    setLogEof(false);
    setLogError(null);
    setLogLoading(context.attemptId !== null);
    setLogAttemptId(context.attemptId);
    setDrawerOpen(true);
  }, [run]);

  const openNode = useCallback(
    (nodeId: string) => {
      if (!run || nodeId === "") return;
      openLog({ nodeId, attemptId: attemptIdForNode(run.attempts, nodeId) });
    },
    [openLog, run],
  );

  const retry = useCallback(() => {
    setLoadError(null);
    setReloadToken((value) => value + 1);
  }, []);

  const value = useMemo(
    () => ({ runId, marks, openNode, run, error: loadError, retry }),
    [runId, marks, openNode, run, loadError, retry],
  );
  const logAttempt = run?.attempts.find((row) => row.id === logAttemptId) ?? null;
  const dryRun = run?.dry_run === true;

  return (
    <CanvasRunContext.Provider value={value}>
      {children}
      <Drawer
        title={logTitle(run?.definition, logNodeId, logAttempt)}
        size={480}
        open={drawerOpen}
        onClose={() => {
          logAttemptRef.current = null;
          logNodeRef.current = null;
          setDrawerOpen(false);
          setLogAttemptId(null);
        }}
        styles={{ body: { background: "var(--surface)" } }}
      >
        {dryRun ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            title="Operators were not executed"
            description="These lines are the check only. No command, query, or downstream write ran."
          />
        ) : null}
        <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
          <Button
            icon={<DownloadOutlined />}
            disabled={logAttemptId === null}
            loading={downloading}
            onClick={() => {
              if (runId === null || logAttemptId === null) return;
              void downloadLog(runId, logAttemptId, message, setDownloading);
            }}
          >
            Download
          </Button>
        </div>
        {runId !== null ? (
          <XcomPanel
            key={logAttemptId ?? "none"}
            runId={runId}
            attemptId={logAttemptId}
            attemptStatus={logAttempt?.status ?? null}
            open={drawerOpen}
          />
        ) : null}
        {logError ? <Alert type="error" showIcon style={{ marginBottom: 12 }} title={logError} /> : null}
        {logText === "" && !logLoading ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <EmptyHint
                title={dryRun ? "No check output yet" : "No log yet"}
                hint={
                  dryRun
                    ? "A dry run records the check here. Operators are not executed."
                    : "Log lines show up here after the attempt starts writing output."
                }
              />
            }
          />
        ) : (
          <div
            ref={logBodyRef}
            onScroll={onLogScroll}
            style={{
              margin: 0,
              minHeight: 240,
              maxHeight: "calc(100vh - 280px)",
              overflow: "auto",
              padding: 16,
              borderRadius: 8,
              background: "var(--surface-2)",
              color: "var(--foreground)",
            }}
          >
            {logLoading && logText === "" ? "Reading log" : <AttemptLog text={logText} />}
          </div>
        )}
        {logEof && logText !== "" ? (
          <Typography.Paragraph type="secondary" style={{ margin: "12px 0 0", fontSize: 12 }}>
            {`Read through the current end (${logOffset} bytes).`}
          </Typography.Paragraph>
        ) : null}
      </Drawer>
    </CanvasRunContext.Provider>
  );
}

export function CanvasRunBanner({
  nodeIds,
  onDismiss,
}: {
  nodeIds: readonly string[];
  onDismiss: () => void;
}) {
  const watched = useCanvasRun();
  if (!watched) return null;
  const { runId, run, error, retry, openNode } = watched;
  if (runId === null && !error) return null;
  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        style={{ marginBottom: 8 }}
        title="Could not load this run"
        description={error}
        action={
          <Space>
            <Button size="small" onClick={retry}>
              Retry
            </Button>
            <Button size="small" onClick={onDismiss}>
              Dismiss
            </Button>
          </Space>
        }
      />
    );
  }
  if (!run) {
    return (
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 8 }}
        title={runId === null ? "Loading run" : `Loading run ${runId}`}
        description="Node status appears here as soon as the run is available."
        action={
          <Button size="small" onClick={onDismiss}>
            Dismiss
          </Button>
        }
      />
    );
  }
  const canvasIds = new Set(nodeIds);
  const model = bannerModel(run, canvasIds);
  const offCanvas = run.attempts.filter((row) => row.node_id !== null && !canvasIds.has(row.node_id));
  const waiting = run.attempts.filter((row) => row.node_id !== null && connectionWaitTag(row) !== null);
  return (
    <Alert
      type={model.type}
      showIcon
      style={{ marginBottom: 8 }}
      title={model.title}
      description={
        <div>
          <div>{model.description}</div>
          {waiting.map((row) => (
            <div key={row.id} style={{ marginTop: 8 }}>
              <Tag color="gold">{connectionWaitTag(row)}</Tag>
              {`${row.node_id} · ${row.connection_wait?.message ?? ""}`}
            </div>
          ))}
          {offCanvas.length > 0 ? (
            <Space wrap size={8} style={{ marginTop: 8 }}>
              {offCanvas.map((row) => (
                <Button
                  key={row.id}
                  size="small"
                  onClick={() => openNode(row.node_id ?? "")}
                >
                  {`View log · ${row.node_id}`}
                </Button>
              ))}
            </Space>
          ) : null}
        </div>
      }
      action={
        <Space>
          <Link href={`/runs/${run.id}`}>Open run detail</Link>
          <Button size="small" onClick={onDismiss}>
            Dismiss
          </Button>
        </Space>
      }
    />
  );
}

function marksFor(run: WatchedRun | null): Map<string, CanvasTone> {
  const marks = new Map<string, CanvasTone>();
  if (!run) return marks;
  for (const node of parseDefinition(run.definition).nodes) {
    const status = nodeAttemptStatus(run.attempts, node.id, run.status);
    if (!status) continue;
    marks.set(node.id, canvasTone(status, run.dry_run));
  }
  return marks;
}

function bannerModel(
  run: WatchedRun,
  canvasIds: ReadonlySet<string>,
): { type: "success" | "info" | "warning" | "error"; title: string; description: string } {
  const onCanvas = parseDefinition(run.definition).nodes.some((node) => canvasIds.has(node.id));
  if (run.dry_run) {
    return {
      type: dryAlertType(run.status),
      title: `Dry run ${run.id} · ${dryStatusLabel(run.status)}`,
      description: onCanvas
        ? "Operators are not executed. Dashed nodes passed the check. Red means the check failed. No downstream data was changed."
        : "Operators were not executed. This dry run's nodes are not on the current canvas, so nothing is colored.",
    };
  }
  if (run.try_node_id) {
    const placed = canvasIds.has(run.try_node_id);
    return {
      type: runAlertType(run.status),
      title: `Try run ${run.id} · ${run.status}`,
      description: placed
        ? `Only ${run.try_node_id} runs. Other nodes are not part of this run. Click that node to read its log.`
        : `Only ${run.try_node_id} is in this run, and that node is not on the current canvas.`,
    };
  }
  return {
    type: runAlertType(run.status),
    title: `Debug run ${run.id} · ${run.status}`,
    description: onCanvas
      ? "Colors follow this run. Click a node to read its log."
      : "This run's nodes are not on the current canvas, so nothing is colored.",
  };
}

function dryStatusLabel(status: string): string {
  switch (status) {
    case "queued":
      return "queued";
    case "running":
      return "checking";
    case "success":
      return "checked";
    case "failed":
      return "check failed";
    case "cancelled":
      return "cancelled";
    default:
      return status;
  }
}

function dryAlertType(status: string): "info" | "warning" | "error" {
  switch (status) {
    case "failed":
      return "error";
    case "cancelled":
      return "warning";
    default:
      return "info";
  }
}

function runAlertType(status: string): "success" | "info" | "warning" | "error" {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return "error";
    case "cancelled":
      return "warning";
    default:
      return "info";
  }
}

function logTitle(definition: unknown, nodeId: string | null, attempt: WatchedAttempt | null): string {
  if (!nodeId) return "Log";
  const node = parseDefinition(definition).nodes.find((item) => item.id === nodeId);
  const label = node ? snapshotNodeLabel(node.operator, node.display_name) : snapshotNodeLabel("", undefined);
  if (attempt) return `Log · ${label} · #${attempt.attempt_number}`;
  return `Log · ${label}`;
}

function readRun(body: unknown): WatchedRun | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.id !== "number" || typeof record.status !== "string") return null;
  if (!Array.isArray(record.attempts)) return null;
  const attempts: WatchedAttempt[] = [];
  for (const item of record.attempts) {
    const row = readAttempt(item);
    if (!row) return null;
    attempts.push(row);
  }
  return {
    id: record.id,
    status: record.status,
    dry_run: record.dry_run === true,
    try_node_id: typeof record.try_node_id === "string" ? record.try_node_id : null,
    definition: record.definition,
    attempts,
  };
}

function readAttempt(body: unknown): WatchedAttempt | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.attempt_number !== "number") return null;
  if (typeof row.status !== "string" || typeof row.read_only !== "boolean") return null;
  if (row.node_id !== null && typeof row.node_id !== "string") return null;
  return {
    id: row.id,
    node_id: row.node_id,
    attempt_number: row.attempt_number,
    status: row.status,
    read_only: row.read_only,
    operator: typeof row.operator === "string" ? row.operator : null,
    connection_wait: readConnectionWait(row.connection_wait),
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
  };
}

function parseLogChunk(body: unknown): { content: string; nextOffset: number; eof: boolean } | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.content !== "string") return null;
  if (typeof record.next_offset !== "number" || !Number.isInteger(record.next_offset) || record.next_offset < 0) {
    return null;
  }
  if (typeof record.eof !== "boolean") return null;
  return { content: record.content, nextOffset: record.next_offset, eof: record.eof };
}

function explainFailure(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) return `Request failed (${status})`;
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  return `Request failed (${status})`;
}

async function downloadLog(
  runId: number,
  attemptId: number,
  message: ReturnType<typeof App.useApp>["message"],
  setDownloading: (value: boolean) => void,
) {
  setDownloading(true);
  try {
    const response = await apiFetch(`/runs/${runId}/attempts/${attemptId}/log?download=true`);
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      message.error(explainFailure(body, response.status));
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${attemptId}.log`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error: unknown) {
    message.error(error instanceof Error ? error.message : "Download failed");
  } finally {
    setDownloading(false);
  }
}
