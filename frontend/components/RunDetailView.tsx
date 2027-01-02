"use client";

import { AttemptLog } from "@/components/AttemptLog";
import { LogSearchBar } from "@/components/LogSearchBar";
import {
  RunArtifactsBar,
  RunArtifactsPanel,
  parseRunArtifacts,
  type RunArtifact,
} from "@/components/RunArtifactsPanel";
import { TaskRunLogs } from "@/components/TaskRunLogs";
import { XcomPanel } from "@/components/XcomPanel";
import { EmptyHint } from "@/components/EmptyHint";
import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import {
  RunSnapshotDiagram,
  attemptIdForNode,
  snapshotNodeCount,
} from "@/components/RunSnapshotDiagram";
import { OperatorCatalogProvider } from "@/components/OperatorCatalogProvider";
import { useSession } from "@/components/SessionGate";
import { PortalHoverTooltip, StatusTag } from "@/components/StatusTag";
import {
  manualMarkTooltip,
  readManualMarks,
  runMarkHeaderLabel,
} from "@/lib/markSuccessDisplay";
import { apiFetch } from "@/lib/api";
import {
  triggerChildRunId,
  attemptForNode,
  connectionWaitTag,
  retryLabel,
  snapshotNodeLabel,
  type AttemptContext,
  type ConnectionWaitRef,
} from "@/lib/attemptStatus";
import { formatInMacau, kindLabel, readDisplayKind, type DisplayKind } from "@/lib/runDisplay";
import { logEndNote, runArtifactsPath, runCanvasHint } from "@/lib/runDetail";
import { parseDefinition } from "@/lib/dagDefinition";
import { canMarkNodeSuccess, canMarkRunSuccess } from "@/lib/markSuccess";
import { useOperatorCatalog } from "@/lib/operatorCatalog";
import { downstreamInOrder } from "@/lib/retryPlan";
import { filterUserLogLines } from "@/lib/logLines";
import { linesForNode, scrollLogTarget } from "@/lib/logSearch";
import {
  RUN_DETAIL_LAYOUT_DEFAULT_RATIO,
  RUN_DETAIL_LAYOUT_DESKTOP_QUERY,
  clampLeftRatio,
  readStoredLayoutMode,
  readStoredLeftRatio,
  writeStoredLayoutMode,
  writeStoredLeftRatio,
  type RunDetailLayoutMode,
} from "@/lib/runDetailLayout";
import {
  isRunActive,
  readRunLogs,
  type LogViewMode,
  type RunLogs,
} from "@/lib/taskWorkspace";
import { useLogSearch, type LogSearchTarget } from "@/lib/useLogSearch";
import { usePinnedLogScroll } from "@/lib/usePinnedLogScroll";
import {
  documentIsVisible,
  subscribeDocumentVisibility,
  useDocumentVisible,
} from "@/lib/useDocumentVisible";
import { canMutateRun } from "@/lib/session";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Alert,
  App,
  Button,
  Checkbox,
  Descriptions,
  Empty,
  Modal,
  Select,
  Space,
  Tag,
  Typography,
} from "@/components/ui/kit";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  Download,
  GripHorizontal,
  GripVertical,
  Rows2,
  X,
} from "lucide-react";
import Link from "next/link";

const CLEAR_CONFIRM_TEXT = "I understand there is no automatic rollback, and I confirm.";
const CONSOLE_MIN_HEIGHT = 160;
const CONSOLE_DEFAULT_HEIGHT = 320;

function subscribeDesktopViewport(onChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(RUN_DETAIL_LAYOUT_DESKTOP_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function desktopViewportSnapshot() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia(RUN_DETAIL_LAYOUT_DESKTOP_QUERY).matches;
}

function desktopViewportServerSnapshot() {
  return true;
}

const REASON_TEXT: Record<string, string> = {
  clear_refused_while_queued_or_running: "Clear was refused because the status is queued or running.",
  confirm_text_mismatch: "Confirmation text must exactly equal \"I understand there is no automatic rollback, and I confirm.\"",
  downstream_traversal_failed: "Downstream traversal failed, so this Clear was refused entirely.",
  concurrency: "This task is already at its concurrency limit, so Clear was refused.",
  retry_nodes_empty: "Select at least one node to retry.",
  duplicate_retry_node: "The same node was listed twice.",
  node_not_in_downstream: "A selected node is not downstream of the node you clicked.",
  mark_success_refused_while_queued_or_running:
    "Mark Success is available after the run finishes. A queued or running run cannot be marked.",
  mark_success_requires_formal_run: "Mark Success is only available on formal runs.",
  node_not_in_graph: "This node is not part of the run snapshot.",
  node_already_succeeded: "This node already succeeded.",
  run_already_succeeded: "This run already succeeded.",
  run_snapshot_missing: "The run snapshot is missing, so this node cannot be marked.",
  lost_update: "This run changed while the request was in flight. Reload and try again.",
};

type AttemptRow = {
  id: number;
  node_id: string | null;
  operator: string | null;
  attempt_number: number;
  status: string;
  read_only: boolean;
  log_path: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  connection_wait?: ConnectionWaitRef | null;
  node_class?: "control" | "executable";
  retry_index?: number;
  ready?: boolean;
  selected_edge?: string | null;
  failure_cause?: string | null;
  lease_expires_at?: string | null;
  first_started_at?: string | null;
  reschedule_at?: string | null;
  reschedule_summary?: string | null;
  marked_success_by?: string | null;
  marked_success_at?: string | null;
  sensor_state?: {
    kind?: unknown;
    summary?: unknown;
    child_run_id?: unknown;
    target_dag_id?: unknown;
    child_status?: unknown;
  } | null;
};

type RunBody = {
  id: number;
  dag_id: number;
  status: string;
  triggered_by: string | null;
  parent_run_id?: number | null;
  trigger_depth?: number;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  attempts: AttemptRow[];
  dag_name?: string;
  kind?: DisplayKind;
  version?: number;
  debug?: boolean;
  try_node_id?: string | null;
  dry_run?: boolean;
  scheduled?: boolean;
  definition?: unknown;
  inputs?: RunInputRow[];
  node_mode?: boolean;
  node_max_parallel?: number | null;
  running_nodes?: number;
  ready_nodes?: number;
  control_nodes?: number;
  permissions?: string[];
  can_view_technical_logs?: boolean;
  marked_success_by?: string | null;
  marked_success_at?: string | null;
  manual_marks?: unknown;
};

type ConsoleTab = "logs" | "xcom" | "artifacts";

export function RunDetailView({
  runId,
  initialNode = null,
  initialAttempt = null,
}: {
  runId: string;
  initialNode?: string | null;
  initialAttempt?: number | null;
}) {
  const { message, modal } = App.useApp();
  const { me } = useSession();
  const operatorCatalog = useOperatorCatalog(Boolean(me));
  const catalogEntries =
    operatorCatalog.status === "ready" ? operatorCatalog.entries : null;
  const router = useRouter();
  const searchParams = useSearchParams();
  const [run, setRun] = useState<RunBody | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Logs are the primary detail on a run page, so the console starts expanded.
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [consoleHeight, setConsoleHeight] = useState(CONSOLE_DEFAULT_HEIGHT);
  const [layoutMode, setLayoutMode] = useState<RunDetailLayoutMode>(() =>
    readStoredLayoutMode(),
  );
  const isWideViewport = useSyncExternalStore(
    subscribeDesktopViewport,
    desktopViewportSnapshot,
    desktopViewportServerSnapshot,
  );
  const [leftRatio, setLeftRatio] = useState(() => readStoredLeftRatio());
  const [consoleTab, setConsoleTab] = useState<ConsoleTab>(() => {
    const tab = searchParams.get("console");
    return tab === "xcom" || tab === "artifacts" ? tab : "logs";
  });
  const [artifacts, setArtifacts] = useState<RunArtifact[]>([]);
  const [artifactsTruncated, setArtifactsTruncated] = useState(false);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [artifactsReloadToken, setArtifactsReloadToken] = useState(0);
  const [allLogs, setAllLogs] = useState<RunLogs | null>(null);
  const [allLogsLoading, setAllLogsLoading] = useState(false);
  const [allLogsError, setAllLogsError] = useState<string | null>(null);
  const [allLogsReloadToken, setAllLogsReloadToken] = useState(0);
  const [logAttemptState, setLogAttemptId] = useState<number | null>(initialAttempt);
  const [logText, setLogText] = useState("");
  const [logOffset, setLogOffset] = useState(0);
  const [logEof, setLogEof] = useState(false);
  const [logLoading, setLogLoading] = useState(initialAttempt !== null);
  const [logError, setLogError] = useState<string | null>(null);
  const [logNodeState, setLogNodeId] = useState<string | null>(initialNode);
  const [logRequestToken, setLogRequestToken] = useState(0);
  const [logView, setLogView] = useState<LogViewMode>("all");
  const [logTechState, setLogTechState] = useState<{
    runId: string;
    allowed: boolean;
  } | null>(null);
  const logCanViewTechnical =
    logTechState?.runId === runId ? logTechState.allowed : null;
  const [copiedLog, setCopiedLog] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [retryNodeId, setRetryNodeId] = useState<string | null>(null);
  const [retryPlan, setRetryPlan] = useState<string[]>([]);
  const [retryChecked, setRetryChecked] = useState<string[]>([]);
  const [retrying, setRetrying] = useState(false);
  const [markNodeId, setMarkNodeId] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);
  const [markRunOpen, setMarkRunOpen] = useState(false);
  const [markingRun, setMarkingRun] = useState(false);
  const [selectedNodeState, setSelectedNodeId] = useState<string | null>(initialNode);
  const [formalTotal, setFormalTotal] = useState<number | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [fitToken, setFitToken] = useState(0);
  const visible = useDocumentVisible();
  const attemptsRef = useRef<AttemptRow[]>([]);
  const logBodyRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const panesRef = useRef<HTMLDivElement>(null);
  const leftRatioRef = useRef(leftRatio);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);
  const permissions = useMemo(() => run?.permissions ?? [], [run?.permissions]);
  const runLoaded = run !== null;
  const runStatus = run?.status ?? null;
  const manualMarks = useMemo(
    () => readManualMarks(run?.manual_marks),
    [run?.manual_marks],
  );
  const runMarkLabel = runMarkHeaderLabel(manualMarks);
  const runMarkTooltip = manualMarkTooltip(manualMarks);
  const canViewDag = permissions.includes("task.view_dag");
  // Run-level readers without task.view_dag never enter node-scoped views:
  // the server also omits the snapshot and attempts, and these derived nulls
  // keep deep-linked ?node= / ?attempt= URLs on the All logs view.
  const selectedNodeId = canViewDag ? selectedNodeState : null;
  const logNodeId = canViewDag ? logNodeState : null;
  const logAttemptId = canViewDag ? logAttemptState : null;
  const onLogScroll = usePinnedLogScroll(logBodyRef, logText, logAttemptId);
  const noDagView = runLoaded && !canViewDag;
  const effectiveSplit = layoutMode === "split" && isWideViewport && !noDagView;
  const effectiveConsoleOpen = effectiveSplit ? true : consoleOpen;
  const canDownloadArtifacts = permissions.includes("task.download_artifacts");
  const canViewLogs = permissions.includes("task.view_logs");
  const canViewXcom = canViewDag && permissions.includes("task.view_xcom");
  const effectiveConsoleTab: ConsoleTab =
    consoleTab === "xcom" && runLoaded && !canViewXcom
      ? "logs"
      : consoleTab === "artifacts" && runLoaded && !canDownloadArtifacts
        ? "logs"
        : consoleTab;
  const canViewTechnicalLogs =
    typeof run?.can_view_technical_logs === "boolean"
      ? run.can_view_technical_logs
      : logCanViewTechnical === true;
  const activeLogView: LogViewMode = canViewTechnicalLogs ? logView : "output";
  const displayedLogText = useMemo(
    () => (activeLogView === "output" ? filterUserLogLines(logText) : logText),
    [activeLogView, logText],
  );
  const logLines = useMemo(
    () => linesForNode(logNodeId ?? "log", displayedLogText),
    [logNodeId, displayedLogText],
  );
  const [logScrollTarget, setLogScrollTarget] = useState<
    | { kind: "match"; nodeId: string; lineIndex: number; matchIndex: number }
    | { kind: "error"; nodeId: string; lineIndex: number }
    | null
  >(null);
  const handleLogSearchNavigate = useCallback((target: LogSearchTarget) => {
    setLogScrollTarget(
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
  const logSearch = useLogSearch({
    lines: logLines,
    onNavigate: handleLogSearchNavigate,
  });
  const { reset: resetLogSearch } = logSearch;

  useEffect(
    () => () => {
      splitDragCleanupRef.current?.();
    },
    [],
  );

  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    let timer = 0;
    const controller = new AbortController();

    async function load() {
      try {
        const response = await apiFetch(`/runs/${runId}`, { signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setRun(null);
          if (response.status === 403) {
            setForbidden(true);
            setLoadError(null);
            return;
          }
          setForbidden(false);
          setLoadError(explainFailure(body, response.status));
          return;
        }
        setForbidden(false);
        const next = readRunBody(body);
        if (!next) {
          setRun(null);
          setForbidden(false);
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

  useEffect(() => {
    attemptsRef.current = run?.attempts ?? [];
  }, [run]);

  useEffect(() => {
    const dagId = run?.dag_id;
    if (dagId === undefined) return;
    let stopped = false;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await apiFetch(`/dags/${dagId}/runs?limit=1`, { signal: controller.signal });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        const total = readTotal(body);
        setFormalTotal(response.ok && total !== null ? total : null);
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setFormalTotal(null);
      }
    })();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [run?.dag_id]);

  useEffect(() => {
    if (!runLoaded || !visible || !canDownloadArtifacts) return;
    let stopped = false;
    let timer = 0;
    const controller = new AbortController();

    async function loadArtifacts(reload: boolean) {
      if (reload) {
        setArtifacts([]);
        setArtifactsTruncated(false);
        setArtifactsError(null);
        setArtifactsLoading(true);
      }
      try {
        const response = await apiFetch(runArtifactsPath(runId, selectedNodeId), {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setArtifactsError(explainFailure(body, response.status));
          return;
        }
        const parsed = parseRunArtifacts(body);
        if (!parsed) {
          setArtifactsError("Artifacts response has an unexpected format");
          return;
        }
        setArtifacts(parsed.artifacts);
        setArtifactsTruncated(parsed.truncated);
        setArtifactsError(null);
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setArtifactsError(error instanceof Error ? error.message : "Request failed");
      } finally {
        if (!stopped && reload) setArtifactsLoading(false);
      }
    }

    void loadArtifacts(true);
    if (runStatus === "queued" || runStatus === "running") {
      const poll = () => {
        timer = window.setTimeout(() => {
          if (stopped) return;
          void loadArtifacts(false).finally(() => {
            if (!stopped) poll();
          });
        }, 1500);
      };
      poll();
    }
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    runId,
    runLoaded,
    runStatus,
    canDownloadArtifacts,
    artifactsReloadToken,
    visible,
    selectedNodeId,
  ]);

  useEffect(() => {
    if (!runLoaded || !visible || selectedNodeId !== null) return;
    let stopped = false;
    let timer = 0;
    let startTimer = 0;
    const controller = new AbortController();

    async function poll() {
      try {
        const viewQuery = logView === "output" ? "?view=output" : "";
        const response = await apiFetch(`/runs/${runId}/logs${viewQuery}`, {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setAllLogsError(explainFailure(body, response.status));
          return;
        }
        const next = readRunLogs(body);
        if (!next) {
          setAllLogsError("Log response has an unexpected format");
          return;
        }
        setAllLogs(next);
        setAllLogsError(null);
        if (isRunActive(next.status)) {
          timer = window.setTimeout(() => {
            if (!stopped) void poll();
          }, 1500);
        }
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setAllLogsError(error instanceof Error ? error.message : "Request failed");
      }
    }

    startTimer = window.setTimeout(() => {
      setAllLogsLoading(true);
      setAllLogsError(null);
      void poll().finally(() => {
        if (!stopped) setAllLogsLoading(false);
      });
    }, 0);
    return () => {
      stopped = true;
      window.clearTimeout(startTimer);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [runId, runLoaded, runStatus, selectedNodeId, visible, logView, allLogsReloadToken]);

  useEffect(() => {
    if (logAttemptId === null) return;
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
        const viewParam = activeLogView === "output" ? "&view=output" : "&view=all";
        const response = await apiFetch(
          `/runs/${runId}/attempts/${attemptId}/log?offset=${offset}${viewParam}`,
          { signal: controller.signal },
        );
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
        if (typeof chunk.canViewTechnicalLogs === "boolean") {
          setLogTechState({ runId, allowed: chunk.canViewTechnicalLogs });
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
        const live =
          row === undefined || row.status === "queued" || row.status === "running" || row.status === "rescheduled";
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
  }, [logAttemptId, runId, logRequestToken, activeLogView]);

  useEffect(() => {
    if (logScrollTarget === null) return;
    const body = logBodyRef.current;
    if (!body) return;
    let element: Element | null = null;
    if (logScrollTarget.kind === "match") {
      for (const candidate of body.querySelectorAll("[data-log-match]")) {
        if (
          candidate.getAttribute("data-log-match") ===
          String(logScrollTarget.matchIndex)
        ) {
          element = candidate;
          break;
        }
      }
    }
    if (!element) {
      const key = `${logScrollTarget.nodeId}:${logScrollTarget.lineIndex}`;
      for (const candidate of body.querySelectorAll("[data-log-line]")) {
        if (candidate.getAttribute("data-log-line") === key) {
          element = candidate;
          break;
        }
      }
    }
    scrollLogTarget(body, element);
  }, [logScrollTarget]);

  function changeLogView(next: LogViewMode) {
    if (next === activeLogView) return;
    setLogText("");
    setLogOffset(0);
    setLogEof(false);
    setLogLoading(logAttemptId !== null);
    setLogError(null);
    setCopiedLog(false);
    setLogView(next);
  }

  function openLog(context: AttemptContext, options?: { switchToLogs?: boolean }) {
    if (options?.switchToLogs !== false) {
      switchConsoleTab("logs");
    }
    const sameTarget =
      context.nodeId === logNodeId && context.attemptId === logAttemptId;
    if (!sameTarget) {
      resetLogSearch();
      setLogScrollTarget(null);
      setLogNodeId(context.nodeId);
      setLogAttemptId(context.attemptId);
      setLogText("");
      setLogOffset(0);
      setLogEof(false);
      setLogError(null);
      setCopiedLog(false);
      setLogLoading(context.attemptId !== null);
    } else if (context.attemptId !== null) {
      // Re-selecting the same node (for example after reloading a deep link)
      // must not clear the visible log while the polling effect is not
      // re-triggered by a state change; keep the text and restart the pull.
      setLogError(null);
      setLogLoading(true);
      setLogRequestToken((value) => value + 1);
    }
    writeLogQuery(context);
  }

  function writeLogQuery(context: AttemptContext | null) {
    const params = new URLSearchParams(window.location.search);
    if (context === null) {
      params.delete("node");
      params.delete("attempt");
    } else {
      params.set("node", context.nodeId);
      if (context.attemptId === null) params.delete("attempt");
      else params.set("attempt", String(context.attemptId));
    }
    const next = params.toString();
    const current = window.location.search.replace(/^\?/, "");
    if (next === current) return;
    router.replace(next ? `/runs/${runId}?${next}` : `/runs/${runId}`, { scroll: false });
  }

  async function copyLog() {
    if (displayedLogText === "") return;
    try {
      await navigator.clipboard.writeText(displayedLogText);
      setCopiedLog(true);
      window.setTimeout(() => setCopiedLog(false), 1600);
    } catch {
      message.error("Copy failed");
    }
  }

  async function downloadLog() {
    if (logAttemptId === null) return;
    setDownloading(true);
    try {
      const viewParam = activeLogView === "output" ? "&view=output" : "&view=all";
      const response = await apiFetch(
        `/runs/${runId}/attempts/${logAttemptId}/log?download=true${viewParam}`,
      );
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        message.error(explainFailure(body, response.status));
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${logAttemptId}.log`;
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

  function beginResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!consoleOpen) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = consoleHeight;
    const maxHeight = Math.max(CONSOLE_MIN_HEIGHT + 80, window.innerHeight - 260);
    function onMove(moveEvent: PointerEvent) {
      const next = startHeight + (startY - moveEvent.clientY);
      setConsoleHeight(Math.max(CONSOLE_MIN_HEIGHT, Math.min(maxHeight, next)));
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setFitToken((value) => value + 1);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function changeLayoutMode() {
    if (!canViewDag || noDagView || !isWideViewport) return;
    const next: RunDetailLayoutMode = effectiveSplit ? "stacked" : "split";
    if (next === layoutMode) return;
    setLayoutMode(next);
    writeStoredLayoutMode(next);
    if (next === "split") setConsoleOpen(true);
    setFitToken((value) => value + 1);
  }

  function commitLeftRatio(next: number, containerWidth?: number, refit = true) {
    const clamped = clampLeftRatio(next, containerWidth);
    leftRatioRef.current = clamped;
    setLeftRatio(clamped);
    writeStoredLeftRatio(clamped);
    if (refit) setFitToken((value) => value + 1);
  }

  function beginSplitResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!effectiveSplit || event.button !== 0) return;
    event.preventDefault();
    const container = panesRef.current;
    if (!container) return;
    splitDragCleanupRef.current?.();
    const rect = container.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const startX = event.clientX;
    const startRatio = leftRatioRef.current;
    const body = document.body;
    const previousUserSelect = body.style.userSelect;
    const previousCursor = body.style.cursor;
    body.style.userSelect = "none";
    body.style.cursor = "col-resize";
    let cleaned = false;

    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      body.style.userSelect = previousUserSelect;
      body.style.cursor = previousCursor;
      if (splitDragCleanupRef.current === cleanup) splitDragCleanupRef.current = null;
    }

    function onMove(moveEvent: PointerEvent) {
      const next = clampLeftRatio(
        startRatio + (moveEvent.clientX - startX) / width,
        width,
      );
      leftRatioRef.current = next;
      setLeftRatio(next);
    }

    function finish() {
      if (cleaned) return;
      cleanup();
      writeStoredLeftRatio(leftRatioRef.current);
      setFitToken((value) => value + 1);
    }

    splitDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  }

  function resetSplitRatio() {
    if (!effectiveSplit) return;
    const width = panesRef.current?.getBoundingClientRect().width;
    commitLeftRatio(RUN_DETAIL_LAYOUT_DEFAULT_RATIO, width);
  }

  function handleSplitterKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!effectiveSplit) return;
    const step = event.shiftKey ? 0.05 : 0.02;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = leftRatioRef.current - step;
    else if (event.key === "ArrowRight") next = leftRatioRef.current + step;
    else if (event.key === "Home") next = 0.3;
    else if (event.key === "End") next = 0.7;
    if (next === null) return;
    event.preventDefault();
    const width = panesRef.current?.getBoundingClientRect().width;
    commitLeftRatio(next, width);
  }

  const inProgress = run?.status === "queued" || run?.status === "running";
  const visibleArtifacts = canDownloadArtifacts ? artifacts : [];
  const inputRows = (run?.inputs ?? []).filter(
    (row) => row && typeof row.name === "string" && row.name !== "",
  );
  const legacyMutate = Boolean(
    me && run && canMutateRun(me.role, me.username, run.triggered_by),
  );
  const allowCancel =
    inProgress && (permissions.includes("task.cancel") || legacyMutate);
  const allowReopen =
    !inProgress && (permissions.includes("task.clear") || legacyMutate);
  const loading = run === null && !loadError;
  const taskLabel = run?.dag_name?.trim() ? run.dag_name : "";
  const taskHref = run ? `/tasks/${run.dag_id}?tab=runs` : "/tasks";
  const attempts = run?.attempts ?? [];
  const rescheduled = attempts.filter((row) => row.status === "rescheduled");
  const retryWaiting = rescheduled.filter(
    (row) =>
      row.sensor_state?.kind === "retry_backoff" ||
      (typeof row.reschedule_summary === "string" &&
        row.reschedule_summary.includes("before retry")),
  );
  const nextReschedule = rescheduled
    .map((row) => row.reschedule_at)
    .filter((value): value is string => typeof value === "string" && value !== "")
    .sort()[0];
  const selectedAttempt = selectedNodeId
    ? attemptForNode(attempts, selectedNodeId)
    : null;
  const markAccess = {
    inProgress,
    debug: run?.debug === true,
    dryRun: run?.dry_run === true,
    status: run?.status ?? null,
    permissions,
    legacyMutate: Boolean(legacyMutate),
  };
  const allowMarkSuccess = canMarkNodeSuccess(markAccess);
  const allowMarkRunSuccess = canMarkRunSuccess(markAccess);
  const canMarkSuccess =
    allowMarkSuccess &&
    selectedNodeId !== null &&
    selectedAttempt?.status !== "success";
  const logAttempts = logNodeId
    ? attempts.filter((row) => row.node_id === logNodeId)
    : [];
  const openAttempt = logAttempts.find((row) => row.id === logAttemptId) ?? null;
  const waiting = attempts.filter((row) => row.node_id !== null && connectionWaitTag(row) !== null);
  const triggerChildren = attempts
    .map((row) => ({ row, childId: triggerChildRunId(row) }))
    .filter((item): item is { row: AttemptRow; childId: number } => item.childId !== null);
  const logEmpty = !logLoading && !logError && displayedLogText === "";
  const retrySelection = retryPlan.filter((id) => retryChecked.includes(id));
  const runningNodes = run?.running_nodes ?? 0;
  const stopping = Boolean(run) && (cancelling || run?.status === "cancelled") && runningNodes > 0;
  const logNodeLabel = logNodeId ? canvasLabel(run?.definition, logNodeId) : "";
  const nodeLabels = useMemo(() => {
    const map: Record<string, string> = {};
    for (const node of parseDefinition(run?.definition).nodes) {
      map[node.id] = snapshotNodeLabel(node.operator, node.display_name);
    }
    return map;
  }, [run?.definition]);

  async function performCancel() {
    setCancelling(true);
    try {
      const response = await apiFetch(`/runs/${runId}/cancel`, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const text = explainFailure(body, response.status);
        message.error(text);
        throw new Error(text);
      }
      setRun(body as RunBody);
      setReloadToken((value) => value + 1);
      message.success("Run cancelled");
    } finally {
      setCancelling(false);
    }
  }

  function openRetry(nodeId: string) {
    const plan = downstreamInOrder(run?.definition, nodeId);
    if (plan === null || plan.length === 0) {
      message.error("This node cannot be retried.");
      return;
    }
    setRetryNodeId(nodeId);
    setRetryPlan(plan);
    setRetryChecked(plan);
  }

  async function performRetry() {
    if (retrying || retryNodeId === null) return;
    const nodeIds = retryPlan.filter((id) => retryChecked.includes(id));
    if (nodeIds.length === 0) return;
    setRetrying(true);
    try {
      const response = await apiFetch(`/runs/${runId}/clear`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirm_text: CLEAR_CONFIRM_TEXT,
          cascade: true,
          node_id: retryNodeId,
          node_ids: nodeIds,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explainFailure(body, response.status));
        return;
      }
      setRun(body as RunBody);
      setReloadToken((value) => value + 1);
      setRetryNodeId(null);
      message.success("Retry queued");
    } finally {
      setRetrying(false);
    }
  }

  async function performMarkSuccess() {
    if (marking || markNodeId === null) return;
    setMarking(true);
    try {
      const response = await apiFetch(
        `/runs/${runId}/nodes/${encodeURIComponent(markNodeId)}/mark-success`,
        { method: "POST" },
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explainFailure(body, response.status));
        return;
      }
      setRun(body as RunBody);
      setReloadToken((value) => value + 1);
      setMarkNodeId(null);
      message.success("Node status updated to Succeeded.");
    } finally {
      setMarking(false);
    }
  }

  async function performMarkRunSuccess() {
    if (markingRun) return;
    setMarkingRun(true);
    try {
      const response = await apiFetch(`/runs/${runId}/mark-success`, {
        method: "POST",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explainFailure(body, response.status));
        return;
      }
      setRun(body as RunBody);
      setReloadToken((value) => value + 1);
      setMarkRunOpen(false);
      message.success("Run status updated to Succeeded.");
    } finally {
      setMarkingRun(false);
    }
  }

  function confirmMarkSuccess() {
    if (!selectedNodeId) return;
    setMarkNodeId(selectedNodeId);
  }

  function confirmCancel() {
    modal.confirm({
      title: "Cancel this run?",
      content:
        "Completed nodes keep their outputs. Running nodes will be terminated immediately, and queued downstream nodes will not start.",
      okText: "Cancel run",
      cancelText: "Back",
      okButtonProps: { danger: true },
      onOk: () => performCancel(),
    });
  }

  function openNodeAttempts(nodeId: string, options?: { switchToLogs?: boolean }) {
    openLog({ nodeId, attemptId: attemptIdForNode(attempts, nodeId) }, options);
  }

  function selectNode(nodeId: string) {
    setSelectedNodeId(nodeId);
    openNodeAttempts(nodeId, { switchToLogs: false });
  }

  function showAllNodes() {
    setSelectedNodeId(null);
    setLogNodeId(null);
    setLogAttemptId(null);
    setLogText("");
    setLogOffset(0);
    setLogEof(false);
    setLogLoading(false);
    setLogError(null);
    setCopiedLog(false);
    resetLogSearch();
    setLogScrollTarget(null);
    const params = new URLSearchParams(window.location.search);
    params.delete("node");
    params.delete("attempt");
    const next = params.toString();
    const current = window.location.search.replace(/^\?/, "");
    if (next !== current) {
      router.replace(next ? `/runs/${runId}?${next}` : `/runs/${runId}`, { scroll: false });
    }
  }

  function toggleConsole() {
    setFitToken((value) => value + 1);
    if (consoleOpen) {
      setConsoleOpen(false);
      return;
    }
    setConsoleOpen(true);
    if (selectedNodeId && logNodeId !== selectedNodeId) openNodeAttempts(selectedNodeId);
  }

  function switchConsoleTab(tab: ConsoleTab) {
    setConsoleTab(tab);
    setConsoleOpen(true);
    const params = new URLSearchParams(window.location.search);
    params.set("console", tab);
    router.replace(`/runs/${runId}?${params.toString()}`, { scroll: false });
  }

  if (forbidden) return <Forbidden />;

  return (
    <div className={`run-detail-page${noDagView ? " run-detail-page--no-dag" : ""}`}>
      <PageHeader
        title={`Run ${runId}`}
        description={
          loadError ? "This run could not be loaded." : loading ? "Loading this run." : undefined
        }
        tags={
          run ? (
            <Space size={8}>
              <StatusTag status={run.status} testId="run-status" manual={manualMarks} />
              {runMarkLabel ? (
                <PortalHoverTooltip content={runMarkTooltip ?? runMarkLabel}>
                  <span data-testid="manual-mark-summary" className="inline-flex">
                    <Tag color="gold">{runMarkLabel}</Tag>
                  </span>
                </PortalHoverTooltip>
              ) : null}
              {run.node_mode && inProgress && !stopping ? (
                <Tag color="blue">
                  {`Running ${runningNodes} / ${run.node_max_parallel ?? 0}`}
                </Tag>
              ) : null}
              {rescheduled.length > 0 ? (
                <Tag color="purple">
                  {`Rescheduled ${rescheduled.length}${
                    nextReschedule ? ` · next ${formatInMacau(nextReschedule)}` : ""
                  }`}
                </Tag>
              ) : null}
              {stopping ? (
                <Tag color="orange">{`Stopping ${runningNodes} running nodes`}</Tag>
              ) : null}
              {typeof run.parent_run_id === "number" ? (
                <Link href={`/runs/${run.parent_run_id}`} data-testid="parent-run-link">
                  <Tag color="blue">{`Parent Run #${run.parent_run_id}`}</Tag>
                </Link>
              ) : null}
              {run.scheduled ? <Tag>Scheduled</Tag> : null}
              {run.kind ? <KindBadge kind={run.kind} /> : null}
              {typeof run.version === "number" ? <Tag>{`v${run.version}`}</Tag> : null}
            </Space>
          ) : null
        }
        extra={
          allowMarkRunSuccess || allowCancel ? (
            <Space size={8}>
              {allowMarkRunSuccess ? (
                <Button icon={<Check aria-hidden="true" />} onClick={() => setMarkRunOpen(true)}>
                  Mark Run Success
                </Button>
              ) : null}
              {allowCancel ? (
                <Button danger loading={cancelling} onClick={confirmCancel}>
                  Cancel
                </Button>
              ) : null}
            </Space>
          ) : null
        }
      />
      {run?.dry_run ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title="This is a dry run"
          description="Only the graph, configuration, and whether connections resolve were checked. Operators were not executed, and downstream data was not changed. Failure reasons are in the node logs."
        />
      ) : null}
      {loadError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title="Could not load the run"
          description={loadError}
          action={
            <Button size="small" onClick={() => setReloadToken((value) => value + 1)}>
              Retry
            </Button>
          }
        />
      ) : null}
      {run ? (
        <div className="run-detail-meta">
          <Descriptions
            size="small"
            column={{ xs: 1, sm: 2, lg: 3 }}
            items={[
              { key: "id", label: "ID", children: String(run.id) },
              {
                key: "task",
                label: "Task",
                children: taskLabel ? <Link href={taskHref}>{taskLabel}</Link> : "—",
              },
              { key: "actor", label: "Triggered by", children: run.triggered_by ?? "—" },
              {
                key: "span",
                label: "Span",
                children: formatRange(run.started_at ?? null, run.finished_at ?? null),
              },
              {
                key: "duration",
                label: "Duration",
                children: formatDuration(run.started_at ?? null, run.finished_at ?? null),
              },
              { key: "runs", label: "Runs", children: formalTotal === null ? "—" : String(formalTotal) },
            ]}
          />
        </div>
      ) : null}
      {run && inputRows.length > 0 ? (
        <section
          className="run-detail-inputs"
          data-testid="run-inputs"
          aria-label="Run Inputs"
        >
          <span className="run-detail-inputs__title">Run Inputs</span>
          <ul className="run-detail-inputs__list">
            {inputRows.map((row) => (
              <li
                key={row.name}
                className="run-detail-inputs__pill"
                data-testid={`run-input-${row.name}`}
                data-sensitive={row.sensitive === true ? "true" : undefined}
              >
                <span className="run-detail-inputs__name">{row.name}</span>
                <span className="run-detail-inputs__value">{inputText(row)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {run ? (
        <div
          className={`run-detail-workspace${noDagView ? " run-detail-workspace--no-dag" : ""}`}
          data-layout-mode={effectiveSplit ? "split" : "stacked"}
          ref={workspaceRef}
        >
          {waiting.length > 0 ? (
            <Alert
              type="info"
              showIcon
              className="run-detail-waiting"
              title={
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {waiting.map((row) => (
                    <div key={row.id}>
                      <Tag color="gold">{connectionWaitTag(row)}</Tag>
                      {`${canvasLabel(run.definition, row.node_id ?? "")} · ${row.connection_wait?.message ?? ""}`}
                    </div>
                  ))}
                </div>
              }
            />
          ) : null}
          {retryWaiting.length > 0 ? (
            <Alert
              type="info"
              showIcon
              className="run-detail-waiting"
              title={
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {retryWaiting.map((row) => (
                    <div key={row.id} data-testid="retry-backoff-wait">
                      <Tag color="purple">Retry backoff</Tag>
                      {`${canvasLabel(run.definition, row.node_id ?? "")} · ${
                        row.reschedule_summary ?? "Waiting before retry"
                      }${
                        row.reschedule_at
                          ? ` · scheduled wake ${formatInMacau(row.reschedule_at)}`
                          : ""
                      }`}
                    </div>
                  ))}
                </div>
              }
            />
          ) : null}
          {triggerChildren.length > 0 ? (
            <Alert
              type="info"
              showIcon
              className="run-detail-waiting"
              title={
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {triggerChildren.map(({ row, childId }) => (
                    <div key={row.id} data-testid={`trigger-child-${row.node_id ?? row.id}`}>
                      <Tag color="magenta">Trigger Task</Tag>
                      {`${canvasLabel(run.definition, row.node_id ?? "")} · `}
                      <Link
                        href={`/runs/${childId}`}
                        data-testid={`triggered-run-link-${row.id}`}
                      >
                        {`Triggered Run #${childId}`}
                      </Link>
                      {typeof row.sensor_state?.child_status === "string"
                        ? ` · ${row.sensor_state.child_status}`
                        : ""}
                      {row.status === "rescheduled" && row.reschedule_summary
                        ? ` · ${row.reschedule_summary}`
                        : ""}
                    </div>
                  ))}
                </div>
              }
            />
          ) : null}
          <div
            className={`run-detail-panes${effectiveSplit ? " is-split" : ""}`}
            ref={panesRef}
            style={
              effectiveSplit
                ? {
                    gridTemplateColumns: `minmax(0, ${leftRatio}fr) 10px minmax(0, ${1 - leftRatio}fr)`,
                  }
                : undefined
            }
          >
          {canViewDag ? (
            <div className="run-detail-canvas">
              <div className="run-detail-canvas__bar">
                <span className="run-detail-canvas__hint" data-testid="run-canvas-hint">
                  {snapshotNodeCount(run.definition) === 0
                    ? "This run has no DAG snapshot"
                    : runCanvasHint({
                        selected: selectedNodeId !== null,
                        canViewLogs,
                        canViewXcom,
                        canDownloadArtifacts,
                      })
                  }
                </span>
                <Space size={8} className="run-detail-canvas__actions">
                  {isWideViewport && !noDagView ? (
                    <Button
                      size="small"
                      data-testid="run-layout-toggle"
                      aria-pressed={effectiveSplit}
                      title={effectiveSplit ? "Switch to stacked view" : "Switch to split view"}
                      icon={
                        effectiveSplit ? (
                          <Rows2 aria-hidden="true" />
                        ) : (
                          <Columns2 aria-hidden="true" />
                        )
                      }
                      onClick={changeLayoutMode}
                    >
                      {effectiveSplit ? "Stacked view" : "Split view"}
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    disabled={selectedNodeId === null || !allowReopen}
                    onClick={() => selectedNodeId && openRetry(selectedNodeId)}
                  >
                    Retry from node
                  </Button>
                  {allowMarkSuccess ? (
                    <Button
                      size="small"
                      icon={<Check aria-hidden="true" />}
                      disabled={!canMarkSuccess}
                      onClick={confirmMarkSuccess}
                    >
                      Mark Success
                    </Button>
                  ) : null}
                </Space>
              </div>
              {snapshotNodeCount(run.definition) === 0 ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={
                    <EmptyHint
                      title="This run has no DAG snapshot"
                      hint="The snapshot is the graph captured when the run was queued."
                    />
                  }
                />
              ) : (
                <OperatorCatalogProvider entries={catalogEntries}>
                  <RunSnapshotDiagram
                    definition={run.definition}
                    attempts={attempts}
                    selectedNodeId={selectedNodeId}
                    onSelectNode={selectNode}
                    onClearSelection={showAllNodes}
                    className="is-fill"
                    fitToken={fitToken}
                    orientation={effectiveSplit ? "vertical" : "horizontal"}
                  />
                </OperatorCatalogProvider>
              )}
            </div>
          ) : null}
          {effectiveSplit ? (
            <div
              className="run-detail-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize console and DAG panes"
              aria-valuemin={30}
              aria-valuemax={70}
              aria-valuenow={Math.round(leftRatio * 100)}
              tabIndex={0}
              title="Drag to resize · Double-click to reset"
              data-testid="run-layout-splitter"
              onPointerDown={beginSplitResize}
              onDoubleClick={resetSplitRatio}
              onKeyDown={handleSplitterKeyDown}
            >
              <GripVertical aria-hidden="true" />
            </div>
          ) : null}
          <section
            className={`run-console${effectiveConsoleOpen ? " is-open" : " is-collapsed"}`}
            style={{
              height: effectiveSplit
                ? "auto"
                : effectiveConsoleOpen
                  ? noDagView
                    ? "auto"
                    : consoleHeight
                  : 52,
            }}
            aria-label="Run console"
          >
            {canViewDag && !effectiveSplit ? (
              <div
                className="run-console__resize"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize console"
                onPointerDown={beginResize}
              >
                <GripHorizontal aria-hidden="true" />
              </div>
            ) : null}
            <div className="run-console__header">
              <div className="run-console__tabs" role="tablist" aria-label="Run console tabs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveConsoleTab === "logs"}
                  className={`run-console__tab${effectiveConsoleTab === "logs" ? " is-active" : ""}`}
                  onClick={() => switchConsoleTab("logs")}
                >
                  Attempt Logs
                </button>
                {canViewXcom ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveConsoleTab === "xcom"}
                    className={`run-console__tab${effectiveConsoleTab === "xcom" ? " is-active" : ""}`}
                    onClick={() => switchConsoleTab("xcom")}
                  >
                    XCom Output
                  </button>
                ) : null}
                {canDownloadArtifacts ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveConsoleTab === "artifacts"}
                    className={`run-console__tab${effectiveConsoleTab === "artifacts" ? " is-active" : ""}`}
                    onClick={() => switchConsoleTab("artifacts")}
                    title={visibleArtifacts.length > 0 ? `${visibleArtifacts.length} artifacts` : "Artifacts"}
                  >
                    Artifacts
                    {visibleArtifacts.length > 0 ? (
                      <span
                        className="run-console__tab-badge"
                        data-testid="artifacts-badge"
                        aria-hidden="true"
                      >
                        {visibleArtifacts.length}
                      </span>
                    ) : null}
                  </button>
                ) : null}
              </div>
              <div className="run-console__title">
                {effectiveConsoleTab === "artifacts" ? (
                  <>
                    <span>{selectedNodeId === null ? "Run artifacts" : logNodeLabel || "Node artifacts"}</span>
                    <span className="run-console__attempt">
                      {visibleArtifacts.length > 0
                        ? `${visibleArtifacts.length} file${visibleArtifacts.length === 1 ? "" : "s"}`
                        : "No files"}
                    </span>
                    {selectedNodeId !== null ? (
                      <Button
                        size="small"
                        type="text"
                        icon={<X size={14} aria-hidden="true" />}
                        aria-label="Clear node selection"
                        data-testid="clear-node-selection"
                        onClick={showAllNodes}
                      />
                    ) : null}
                  </>
                ) : selectedNodeId !== null && logNodeLabel ? (
                  <>
                    <span>{logNodeLabel}</span>
                    {openAttempt ? (
                      <span className="run-console__attempt">{`${openAttempt.attempt_number}${
                        retryLabel(openAttempt.retry_index ?? null)
                          ? ` · ${retryLabel(openAttempt.retry_index ?? null)}`
                          : ""
                      }`}</span>
                    ) : null}
                    <Button
                      size="small"
                      type="text"
                      icon={<X size={14} aria-hidden="true" />}
                      aria-label="Clear node selection"
                      data-testid="clear-node-selection"
                      onClick={showAllNodes}
                    />
                  </>
                ) : effectiveConsoleTab === "logs" ? (
                  <>
                    <span>All logs</span>
                    <span className="run-console__attempt">
                      {noDagView ? "Run output" : "All nodes"}
                    </span>
                  </>
                ) : (
                  <>
                    <span>All XCom</span>
                    <span className="run-console__attempt">
                      {noDagView ? "Run output" : "All nodes"}
                    </span>
                  </>
                )}
              </div>
              <div className="run-console__actions">
                {selectedNodeId !== null && effectiveConsoleTab !== "artifacts" ? (
                  <>
                    {effectiveConsoleTab === "logs" && canViewTechnicalLogs ? (
                      <div
                        role="group"
                        aria-label="Log view"
                        className="inline-flex h-6 items-center rounded-md border border-border bg-surface-2 p-0.5 text-xs"
                      >
                        <button
                          type="button"
                          data-testid="log-view-all"
                          aria-pressed={activeLogView === "all"}
                          onClick={() => changeLogView("all")}
                          className={
                            activeLogView === "all"
                              ? "h-full rounded bg-surface px-2 font-medium text-foreground shadow-xs"
                              : "h-full rounded px-2 font-medium text-fg-muted hover:text-foreground"
                          }
                        >
                          All logs
                        </button>
                        <button
                          type="button"
                          data-testid="log-view-output"
                          aria-pressed={activeLogView === "output"}
                          onClick={() => changeLogView("output")}
                          className={
                            activeLogView === "output"
                              ? "h-full rounded bg-surface px-2 font-medium text-foreground shadow-xs"
                              : "h-full rounded px-2 font-medium text-fg-muted hover:text-foreground"
                          }
                        >
                          Output only
                        </button>
                      </div>
                    ) : null}
                    <Select
                      size="small"
                      style={{ width: 180 }}
                      placeholder="Select an attempt"
                      value={logAttemptId ?? undefined}
                      disabled={logAttempts.length === 0}
                      options={logAttempts.map((row) => {
                        const retry = retryLabel(row.retry_index);
                        const suffix = retry ? ` · ${retry}` : "";
                        return {
                          value: row.id,
                          label: `${row.attempt_number}${suffix}`,
                        };
                      })}
                      onChange={(value: number) => {
                        if (logNodeId === null) return;
                        openLog({ nodeId: logNodeId, attemptId: value });
                      }}
                    />
                    <Button
                      size="small"
                      icon={copiedLog ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                      aria-label="Copy logs"
                      disabled={displayedLogText === ""}
                      onClick={() => void copyLog()}
                    >
                      {copiedLog ? "Copied" : "Copy"}
                    </Button>
                    <Button
                      size="small"
                      icon={<Download />}
                      disabled={logAttemptId === null}
                      loading={downloading}
                      onClick={() => void downloadLog()}
                    >
                      Download
                    </Button>
                  </>
                ) : null}
                {!effectiveSplit ? (
                  <Button
                    size="small"
                    aria-label={effectiveConsoleOpen ? "Collapse console" : "Expand console"}
                    onClick={toggleConsole}
                  >
                    {effectiveConsoleOpen ? (
                      <ChevronDown aria-hidden="true" />
                    ) : (
                      <ChevronUp aria-hidden="true" />
                    )}
                  </Button>
                ) : null}
              </div>
            </div>
            {effectiveConsoleOpen ? (
              <div
                className={
                  effectiveConsoleTab === "logs"
                    ? selectedNodeId === null
                      ? "run-console__body run-console__body--all-logs"
                      : "run-console__body run-console__body--logs"
                    : effectiveConsoleTab === "artifacts"
                      ? "run-console__body run-console__body--artifacts"
                      : "run-console__body"
                }
              >
                {effectiveConsoleTab === "logs" ? (
                  selectedNodeId === null ? (
                    <TaskRunLogs
                      runId={run?.id ?? null}
                      logs={allLogs && allLogs.run_id === run?.id ? allLogs : null}
                      loading={allLogsLoading}
                      error={allLogsError}
                      onRetry={() => setAllLogsReloadToken((value) => value + 1)}
                      artifacts={visibleArtifacts}
                      artifactsTruncated={artifactsTruncated}
                      canDownloadArtifacts={canDownloadArtifacts}
                      logView={logView}
                      onLogViewChange={setLogView}
                      embedded
                      showArtifactsBar={false}
                      hideNodeIdentity={noDagView}
                    />
                  ) : (
                  <>
                    {logError ? (
                      <Alert type="error" showIcon style={{ marginBottom: 8 }} title={logError} />
                    ) : null}
                    {logNodeId !== null ? (
                      <div className="mb-2">
                        <LogSearchBar
                          query={logSearch.query}
                          onQueryChange={logSearch.setQuery}
                          total={logSearch.matches.length}
                          activeIndex={logSearch.activeIndex}
                          onPrev={() => logSearch.navigate(-1)}
                          onNext={() => logSearch.navigate(1)}
                          errorsOnly={logSearch.errorsOnly}
                          onToggleErrorsOnly={logSearch.toggleErrorsOnly}
                          errorCount={logSearch.errorCount}
                          onNextError={logSearch.nextError}
                          disabled={logAttemptId === null || logEmpty}
                        />
                      </div>
                    ) : null}
                    {logNodeId === null ? (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title="Pick a node"
                            hint="Select any node in the DAG to read its attempt logs here."
                          />
                        }
                      />
                    ) : logEmpty ? (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          activeLogView === "output" && openAttempt?.status === "failed" ? (
                            <EmptyHint
                              title="Node failed"
                              hint={
                                canViewTechnicalLogs
                                  ? "Switch to All logs to view technical details."
                                  : "Contact the task editor or an administrator for technical details."
                              }
                            />
                          ) : activeLogView === "output" && openAttempt?.status === "skipped" ? (
                            <EmptyHint
                              title="Node skipped"
                              hint="This node was skipped. Open All logs to see the skip reason."
                            />
                          ) : activeLogView === "output" && openAttempt?.status === "success" ? (
                            <EmptyHint
                              title="No printed output"
                              hint="This node succeeded without printing any user-facing output."
                            />
                          ) : (
                            <EmptyHint
                              title="No log yet"
                              hint="Log lines show up here after the attempt starts writing output."
                            />
                          )
                        }
                      />
                    ) : (
                      <div
                        ref={logBodyRef}
                        onScroll={onLogScroll}
                        className="run-console__log"
                        data-testid="attempt-log-viewport"
                      >
                        {logLoading && displayedLogText === "" ? (
                          <span className="run-console__log-loading">Reading log</span>
                        ) : (
                          <AttemptLog
                            text={displayedLogText}
                            matches={logSearch.matches}
                            activeMatchIndex={logSearch.activeIndex}
                            errorsOnly={logSearch.errorsOnly}
                            activeErrorLine={
                              logSearch.activeErrorLine?.lineIndex ?? null
                            }
                            lineKeyPrefix={logNodeId ?? "log"}
                          />
                        )}
                      </div>
                    )}
                    {logEof && displayedLogText !== "" ? (
                      <Typography.Paragraph
                        type="secondary"
                        className="run-console__eof"
                        data-testid="log-eof-note"
                      >
                        {logEndNote(activeLogView, logOffset, displayedLogText)}
                      </Typography.Paragraph>
                    ) : null}
                  </>
                  )
                ) : effectiveConsoleTab === "artifacts" && canDownloadArtifacts ? (
                  <RunArtifactsPanel
                    runId={runId}
                    artifacts={visibleArtifacts}
                    loading={artifactsLoading}
                    error={artifactsError}
                    truncated={artifactsTruncated}
                    onRetry={() => setArtifactsReloadToken((value) => value + 1)}
                    emptyTitle={
                      selectedNodeId === null ? undefined : "No artifacts from this node"
                    }
                    emptyHint={
                      selectedNodeId === null
                        ? undefined
                        : "Only files last written by the selected node appear here. Click empty canvas or the × button to see every run artifact."
                    }
                  />
                ) : (
                  <div className="run-console__xcom">
                    <XcomPanel
                      runId={runId}
                      attemptId={selectedNodeId === null ? null : logAttemptId}
                      attemptStatus={openAttempt?.status ?? null}
                      open={effectiveConsoleOpen && effectiveConsoleTab === "xcom" && canViewXcom}
                      canView={canViewXcom}
                      selectedNodeId={selectedNodeId}
                      nodeLabels={nodeLabels}
                      hideNodeIdentity={noDagView}
                    />
                  </div>
                )}
              </div>
            ) : null}
          </section>
          </div>
          {canDownloadArtifacts &&
          visibleArtifacts.length > 0 &&
          effectiveConsoleTab !== "artifacts" ? (
            <RunArtifactsBar
              runId={runId}
              artifacts={visibleArtifacts}
              truncated={artifactsTruncated}
              standalone
            />
          ) : null}
        </div>
      ) : null}
      <Modal
        title={retryNodeId ? `Retry from ${canvasLabel(run?.definition, retryNodeId)}` : "Retry"}
        open={retryNodeId !== null}
        okText="Confirm"
        cancelText="Cancel"
        confirmLoading={retrying}
        okButtonProps={{ disabled: retrySelection.length === 0 }}
        onCancel={() => {
          if (!retrying) setRetryNodeId(null);
        }}
        onOk={() => void performRetry()}
      >
        <Typography.Paragraph style={{ marginTop: 0 }}>
          Same run. Checked nodes run again. Unchecked nodes keep their status.
        </Typography.Paragraph>
        <Checkbox.Group
          value={retryChecked}
          onChange={(checked) => setRetryChecked(checked.map((item) => String(item)))}
          style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }}
        >
          {retryPlan.map((id) => (
            <Checkbox key={id} value={id}>
              {canvasLabel(run?.definition, id)}
            </Checkbox>
          ))}
        </Checkbox.Group>
      </Modal>
      <Modal
        title={
          markNodeId
            ? `Mark "${canvasLabel(run?.definition, markNodeId)}" as Succeeded?`
            : "Mark Success"
        }
        open={markNodeId !== null}
        okText="Mark Node Succeeded"
        cancelText="Cancel"
        confirmLoading={marking}
        onCancel={() => {
          if (!marking) setMarkNodeId(null);
        }}
        onOk={() => void performMarkSuccess()}
      >
        <Typography.Paragraph style={{ marginTop: 0 }}>
          Updates this node&apos;s status to Succeeded and records an audit entry.
        </Typography.Paragraph>
        <Alert
          type="warning"
          showIcon
          title="Node status only"
          description="No execution is triggered. To run downstream nodes, clear them manually."
        />
      </Modal>
      <Modal
        title="Mark Entire Run as Succeeded?"
        open={markRunOpen}
        okText="Mark Run Succeeded"
        cancelText="Cancel"
        confirmLoading={markingRun}
        onCancel={() => {
          if (!markingRun) setMarkRunOpen(false);
        }}
        onOk={() => void performMarkRunSuccess()}
      >
        <Typography.Paragraph style={{ marginTop: 0 }}>
          Marks this run as Succeeded and records an audit entry. Every node keeps its
          current status and attempts, including Failed, Cancelled, and Succeeded nodes.
        </Typography.Paragraph>
        <Alert
          type="warning"
          showIcon
          title="Run status only"
          description="No nodes will be executed or queued. Use Mark Success on a node to mark that node individually."
        />
      </Modal>
    </div>
  );
}

type RunInputRow = {
  name: string;
  type: string;
  sensitive?: boolean;
  value?: unknown;
  file?: { name?: string; size?: number } | null;
};

function inputText(row: RunInputRow): string {
  if (row.type === "file") {
    const size = row.file && typeof row.file.size === "number" ? row.file.size : null;
    if (size === null) return "—";
    if (row.sensitive || typeof row.file?.name !== "string" || row.file.name === "") {
      return `${size} bytes`;
    }
    return `${row.file.name} (${size} bytes)`;
  }
  if (row.sensitive) return "Hidden";
  if (row.value === undefined || row.value === null || row.value === "") return "—";
  if (typeof row.value === "boolean") return row.value ? "true" : "false";
  if (Array.isArray(row.value)) return row.value.map((item) => String(item)).join(", ");
  return String(row.value);
}

function KindBadge({ kind }: { kind: DisplayKind }) {
  const label = kindLabel(kind);
  if (!label) return null;
  return <Tag>{label}</Tag>;
}

function readTotal(body: unknown): number | null {
  if (!body || typeof body !== "object") return null;
  const total = (body as { total?: unknown }).total;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0) return null;
  return total;
}

function canvasLabel(definition: unknown, nodeId: string): string {
  const node = parseDefinition(definition).nodes.find((item) => item.id === nodeId);
  if (!node) return snapshotNodeLabel("", undefined);
  return snapshotNodeLabel(node.operator, node.display_name);
}

function formatRange(start: string | null, end: string | null): string {
  if (!start && !end) return "—";
  return `${formatInMacau(start)} – ${formatInMacau(end)}`;
}

function readRunBody(body: unknown): RunBody | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.status !== "string" || !Array.isArray(row.attempts)) {
    return null;
  }
  const kind = readDisplayKind(row.kind);
  if (kind === null || typeof row.version !== "number" || !Number.isInteger(row.version)) return null;
  return { ...(row as RunBody), kind, version: row.version };
}

function formatDuration(start: string | null, end: string | null): string {
  if (!start || !end) return "—";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} min ${rest} s`;
}

function parseLogChunk(
  body: unknown,
): {
  content: string;
  nextOffset: number;
  eof: boolean;
  canViewTechnicalLogs?: boolean;
} | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.content !== "string") return null;
  if (typeof record.next_offset !== "number" || !Number.isInteger(record.next_offset) || record.next_offset < 0) {
    return null;
  }
  if (typeof record.eof !== "boolean") return null;
  return {
    content: record.content,
    nextOffset: record.next_offset,
    eof: record.eof,
    canViewTechnicalLogs:
      typeof record.can_view_technical_logs === "boolean"
        ? record.can_view_technical_logs
        : undefined,
  };
}

function explainFailure(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return `Request body is invalid (${status})`;
  if (detail && typeof detail === "object" && "reason" in detail) {
    const reason = String((detail as { reason: unknown }).reason);
    const text = REASON_TEXT[reason] ?? reason;
    if ("cause" in detail && (detail as { cause?: unknown }).cause) {
      return `${text} (${String((detail as { cause: unknown }).cause)})`;
    }
    return text;
  }
  if (detail && typeof detail === "object" && "message" in detail) {
    const messageText = (detail as { message: unknown }).message;
    if (messageText === "invalid transition") return "This run can no longer be changed that way.";
    if (typeof messageText === "string" && messageText) return messageText;
  }
  return `Request failed (${status})`;
}
