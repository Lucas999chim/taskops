"use client";

import { AttemptLog } from "@/components/AttemptLog";
import { XcomPanel } from "@/components/XcomPanel";
import { EmptyHint } from "@/components/EmptyHint";
import { StatusTag } from "@/components/StatusTag";
import { apiFetch } from "@/lib/api";
import {
  attemptForNode,
  attemptIdForNode,
  canvasTone,
  snapshotNodeLabel,
  connectionWaitTag,
  nodeAttemptStatus,
  readConnectionWait,
  type AttemptRef,
  type CanvasTone,
} from "@/lib/attemptStatus";
import { parseDefinition } from "@/lib/dagDefinition";
import { formatDurationMs, formatRelativeTime, parseRunTime } from "@/lib/runDisplay";
import { usePinnedLogScroll } from "@/lib/usePinnedLogScroll";
import {
  documentIsVisible,
  subscribeDocumentVisibility,
  useDocumentVisible,
} from "@/lib/useDocumentVisible";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  GripHorizontal,
  X,
} from "lucide-react";
import { Alert, App, Button, Empty, Select, Tag, Typography } from "@/components/ui/kit";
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
  kind?: string;
  dry_run: boolean;
  try_node_id: string | null;
  definition: unknown;
  created_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  attempts: WatchedAttempt[];
};

type HistoryRow = {
  id: number;
  kind: string;
  status: string;
  try_node_id: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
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

const CONSOLE_MIN_HEIGHT = 180;
const CONSOLE_DEFAULT_HEIGHT = 300;
const COLLAPSED_HEIGHT = 52;
const HISTORY_LIMIT = 10;

export function useCanvasRun(): CanvasRunValue | null {
  return useContext(CanvasRunContext);
}

export function CanvasRunProvider({
  dagId,
  runId,
  onSelectRun,
  onClose,
  children,
}: {
  dagId: number;
  runId: number | null;
  onSelectRun?: (runId: number) => void;
  onClose?: () => void;
  children: ReactNode;
}) {
  const { message } = App.useApp();
  const [run, setRun] = useState<WatchedRun | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [panelOpen, setPanelOpen] = useState(runId !== null);
  const [panelHeight, setPanelHeight] = useState(CONSOLE_DEFAULT_HEIGHT);
  const [consoleTab, setConsoleTab] = useState<"logs" | "xcom">("logs");
  const [activeNodeOverride, setActiveNodeOverride] = useState<string | null>(null);
  const [logAttemptId, setLogAttemptId] = useState<number | null>(null);
  const [logText, setLogText] = useState("");
  const [logOffset, setLogOffset] = useState(0);
  const [logEof, setLogEof] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const visible = useDocumentVisible();
  const attemptsRef = useRef<WatchedAttempt[]>([]);
  const logAttemptRef = useRef<number | null>(null);
  const logNodeRef = useRef<string | null>(null);
  const logBodyRef = useRef<HTMLDivElement>(null);
  const onLogScroll = usePinnedLogScroll(logBodyRef, logText, logAttemptId);

  useEffect(() => {
    attemptsRef.current = run?.attempts ?? [];
  }, [run]);

  useEffect(() => {
    if (runId === null || !visible) return;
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
  }, [runId, reloadToken, visible]);

  const live = run?.status === "queued" || run?.status === "running";

  useEffect(() => {
    if (!live || !visible) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, visible]);

  const tryNodeId = run?.try_node_id ?? null;
  const activeNodeId = activeNodeOverride ?? tryNodeId;

  useEffect(() => {
    if (!tryNodeId) return;
    let stopped = false;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await apiFetch(
          `/dags/${dagId}/debug-runs?limit=50`,
          { signal: controller.signal },
        );
        const body: unknown = await response.json().catch(() => null);
        if (stopped || !response.ok) return;
        const rows = readHistory(body);
        if (!rows) return;
        setHistory(
          rows
            .filter((row) => row.kind === "try" && row.try_node_id === tryNodeId)
            .slice(0, HISTORY_LIMIT),
        );
      } catch {
        if (!stopped) setHistory([]);
      }
    })();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [dagId, tryNodeId, runId, run?.status]);

  const startLog = useCallback((nodeId: string, attemptId: number | null) => {
    logAttemptRef.current = attemptId;
    logNodeRef.current = nodeId;
    setLogAttemptId(attemptId);
    setLogText("");
    setLogOffset(0);
    setLogEof(false);
    setLogError(null);
    setLogLoading(attemptId !== null);
    setCopied(false);
  }, []);

  useEffect(() => {
    if (!panelOpen || !run || !activeNodeId) return;
    const attemptId = attemptIdForNode(run.attempts, activeNodeId);
    if (attemptId === null) return;
    if (logAttemptRef.current === attemptId && logNodeRef.current === activeNodeId) return;
    startLog(activeNodeId, attemptId);
  }, [activeNodeId, panelOpen, run, startLog]);

  useEffect(() => {
    if (logAttemptId === null || runId === null) return;
    const attemptId = logAttemptId;
    let stopped = false;
    let pulling = false;
    let timer = 0;
    let offset = 0;
    let text = "";
    const controller = new AbortController();

    async function pull() {
      if (stopped || pulling || !documentIsVisible()) return;
      pulling = true;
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
        const attemptLive =
          row === undefined || row.status === "queued" || row.status === "running" || row.status === "rescheduled";
        if (stopped) return;
        if (!chunk.eof && advanced && chunk.content.length > 0) {
          timer = window.setTimeout(() => void pull(), 0);
          return;
        }
        if (!chunk.eof || attemptLive) {
          timer = window.setTimeout(() => void pull(), 1000);
        }
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setLogError(error instanceof Error ? error.message : "Request failed");
        setLogLoading(false);
      } finally {
        pulling = false;
      }
    }

    const stopVisibilityWatch = subscribeDocumentVisibility((nextVisible) => {
      if (stopped) return;
      window.clearTimeout(timer);
      if (nextVisible) void pull();
    });

    void pull();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stopVisibilityWatch();
      controller.abort();
    };
  }, [logAttemptId, runId]);

  const marks = useMemo(() => marksFor(run), [run]);

  const openNode = useCallback(
    (nodeId: string) => {
      if (!run || nodeId === "") return;
      const inRun = parseDefinition(run.definition).nodes.some((node) => node.id === nodeId);
      if (!inRun) return;
      setPanelOpen(true);
      setActiveNodeOverride(nodeId);
      const attemptId = attemptIdForNode(run.attempts, nodeId);
      if (logAttemptRef.current !== attemptId || logNodeRef.current !== nodeId) {
        startLog(nodeId, attemptId);
      }
    },
    [run, startLog],
  );

  const retry = useCallback(() => {
    setLoadError(null);
    setReloadToken((value) => value + 1);
  }, []);

  const value = useMemo(
    () => ({ runId, marks, openNode, run, error: loadError, retry }),
    [runId, marks, openNode, run, loadError, retry],
  );

  const activeAttempt = run && activeNodeId ? attemptForNode(run.attempts, activeNodeId) : null;
  const duration = durationMs(run, activeAttempt, live, now);
  const title = panelTitle(run);
  const nodeLabel = activeNodeId ? canvasLabel(run?.definition, activeNodeId) : "";
  const historyOptions = history.map((row) => ({
    value: row.id,
    label: `${row.id} · ${statusLabel(row.status)} · ${formatRelativeTime(
      row.started_at ?? row.created_at,
      now,
    )}`,
  }));
  if (run && tryNodeId && !history.some((row) => row.id === run.id)) {
    historyOptions.unshift({
      value: run.id,
      label: `${run.id} · ${statusLabel(run.status)} · ${formatRelativeTime(
        run.started_at ?? run.created_at,
        now,
      )}`,
    });
  }

  function beginResize(event: React.PointerEvent<HTMLDivElement>) {
    if (!panelOpen) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = panelHeight;
    const maxHeight = Math.max(CONSOLE_MIN_HEIGHT + 80, window.innerHeight - 260);
    function onMove(moveEvent: PointerEvent) {
      const next = startHeight + (startY - moveEvent.clientY);
      setPanelHeight(Math.max(CONSOLE_MIN_HEIGHT, Math.min(maxHeight, next)));
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  async function copyLog() {
    if (logText === "") return;
    try {
      await navigator.clipboard.writeText(logText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      message.error("Could not copy the log");
    }
  }

  return (
    <CanvasRunContext.Provider value={value}>
      {children}
      {runId !== null ? (
        <section
          className="run-console design-test-console"
          data-testid="design-test-console"
          style={{ height: panelOpen ? panelHeight : COLLAPSED_HEIGHT }}
          aria-label="Test output"
        >
          <div
            className="run-console__resize"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize test output"
            onPointerDown={beginResize}
          >
            <GripHorizontal aria-hidden="true" />
          </div>
          <div className="run-console__header">
            <div className="run-console__tabs" role="tablist" aria-label="Test output tabs">
              <button
                type="button"
                role="tab"
                aria-selected={consoleTab === "logs"}
                className={`run-console__tab${consoleTab === "logs" ? " is-active" : ""}`}
                onClick={() => {
                  setConsoleTab("logs");
                  setPanelOpen(true);
                }}
              >
                Attempt Logs
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={consoleTab === "xcom"}
                className={`run-console__tab${consoleTab === "xcom" ? " is-active" : ""}`}
                onClick={() => {
                  setConsoleTab("xcom");
                  setPanelOpen(true);
                }}
              >
                XCom Output
              </button>
            </div>
            <div className="run-console__title">
              <span>{nodeLabel ? `${title} · ${nodeLabel}` : title}</span>
              {run?.try_node_id ? (
                <span className="run-console__attempt">{`Run ${run.id}`}</span>
              ) : null}
            </div>
            <div className="run-console__actions">
              <StatusTag status={run?.status ?? "queued"} />
              <span className="design-test-console__duration">{formatDurationMs(duration)}</span>
              {history.length > 1 && onSelectRun ? (
                <Select
                  size="small"
                  style={{ width: 220 }}
                  aria-label="Recent tests"
                  value={runId ?? undefined}
                  options={historyOptions}
                  onChange={(value: number) => onSelectRun(Number(value))}
                />
              ) : null}
              <Button
                size="small"
                icon={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                aria-label="Copy logs"
                disabled={logText === ""}
                onClick={() => void copyLog()}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
              <Button
                size="small"
                icon={<Download />}
                disabled={logAttemptId === null}
                loading={downloading}
                onClick={() => {
                  if (runId === null || logAttemptId === null) return;
                  void downloadLog(runId, logAttemptId, message, setDownloading);
                }}
              >
                Download
              </Button>
              <Button
                size="small"
                aria-label={panelOpen ? "Collapse test output" : "Expand test output"}
                onClick={() => setPanelOpen((current) => !current)}
              >
                {panelOpen ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
              </Button>
              {onClose ? (
                <Button
                  size="small"
                  aria-label="Close test output"
                  onClick={onClose}
                >
                  <X aria-hidden="true" />
                </Button>
              ) : null}
            </div>
          </div>
          {panelOpen ? (
            <div className="run-console__body">
              {loadError ? (
                <Alert
                  type="error"
                  showIcon
                  title="Could not load this run"
                  description={loadError}
                  action={
                    <Button size="small" onClick={retry}>
                      Retry
                    </Button>
                  }
                />
              ) : null}
              {!run && !loadError ? (
                <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
                  Loading run…
                </Typography.Paragraph>
              ) : null}
              {run && nodeLabel ? (
                <div className="design-test-console__node">
                  <span>{nodeLabel}</span>
                  {activeAttempt ? (
                    <span className="run-console__attempt">{`${activeAttempt.attempt_number}`}</span>
                  ) : null}
                  {connectionWaitTag(activeAttempt) ? (
                    <Tag color="gold">{connectionWaitTag(activeAttempt)}</Tag>
                  ) : null}
                </div>
              ) : null}
              {run && consoleTab === "logs" ? (
                logError ? (
                  <Alert type="error" showIcon style={{ marginBottom: 8 }} title={logError} />
                ) : activeNodeId === null ? (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={
                      <EmptyHint
                        title="Pick a node"
                        hint="Select a node in the DAG to read its test output here."
                      />
                    }
                  />
                ) : logText === "" && !logLoading ? (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={
                      <EmptyHint
                        title={live ? "Waiting for output" : "No log yet"}
                        hint={
                          live
                            ? "The tested node is starting. Output appears here as it is written."
                            : "This test did not write any log lines."
                        }
                      />
                    }
                  />
                ) : (
                  <div ref={logBodyRef} onScroll={onLogScroll} className="run-console__log">
                    {logLoading && logText === "" ? "Reading log" : <AttemptLog text={logText} terminal />}
                  </div>
                )
              ) : null}
              {run && consoleTab === "xcom" ? (
                activeNodeId === null ? (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={
                      <EmptyHint
                        title="Pick a node"
                        hint="Select a node in the DAG to read its XCom output here."
                      />
                    }
                  />
                ) : (
                  <XcomPanel
                    runId={run.id}
                    attemptId={logAttemptId}
                    attemptStatus={activeAttempt?.status ?? null}
                    open={panelOpen && consoleTab === "xcom"}
                  />
                )
              ) : null}
              {logEof && logText !== "" && consoleTab === "logs" ? (
                <Typography.Paragraph type="secondary" className="run-console__eof">
                  {`Read through the current end (${logOffset} bytes).`}
                </Typography.Paragraph>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </CanvasRunContext.Provider>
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

function durationMs(
  run: WatchedRun | null,
  attempt: AttemptRef | null,
  live: boolean,
  now: number,
): number | null {
  if (!run) return null;
  const start = parseRunTime(
    attempt?.started_at ?? run.started_at ?? run.created_at,
  );
  if (!start) return null;
  const end =
    parseRunTime(attempt?.finished_at) ??
    (live ? new Date(now) : parseRunTime(run.finished_at));
  if (!end) return null;
  return Math.max(0, end.getTime() - start.getTime());
}

function panelTitle(run: WatchedRun | null): string {
  if (!run) return "Test output";
  if (run.dry_run) return "Dry run output";
  if (run.try_node_id) return "Test output";
  if (run.kind === "debug") return "Debug run output";
  return "Run output";
}

function canvasLabel(definition: unknown, nodeId: string): string {
  const node = parseDefinition(definition).nodes.find((item) => item.id === nodeId);
  if (!node) return nodeId;
  return snapshotNodeLabel(node.operator, node.display_name);
}

function statusLabel(status: string): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "rescheduled":
      return "Rescheduled";
    case "success":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Skipped";
    default:
      return status;
  }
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
    kind: typeof record.kind === "string" ? record.kind : undefined,
    dry_run: record.dry_run === true,
    try_node_id: typeof record.try_node_id === "string" ? record.try_node_id : null,
    definition: record.definition,
    created_at: typeof record.created_at === "string" ? record.created_at : null,
    started_at: typeof record.started_at === "string" ? record.started_at : null,
    finished_at: typeof record.finished_at === "string" ? record.finished_at : null,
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

function readHistory(body: unknown): HistoryRow[] | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.items)) return null;
  const rows: HistoryRow[] = [];
  for (const item of record.items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "number" || typeof row.kind !== "string") continue;
    if (typeof row.status !== "string") continue;
    rows.push({
      id: row.id,
      kind: row.kind,
      status: row.status,
      try_node_id: typeof row.try_node_id === "string" ? row.try_node_id : null,
      created_at: typeof row.created_at === "string" ? row.created_at : null,
      started_at: typeof row.started_at === "string" ? row.started_at : null,
      finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
    });
  }
  return rows;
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
