"use client";

import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Folder,
  FolderPlus,
  KeyRound,
  Layers,
  Loader2,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { CloneTaskDialog } from "@/components/CloneTaskDialog";
import { DesignView } from "@/components/DesignView";
import { EmptyHint } from "@/components/EmptyHint";
import { FailureAlertsSettings } from "@/components/FailureAlertsSettings";
import { ImportTaskDialog } from "@/components/ImportTaskDialog";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { TaskHistoryPanel } from "@/components/TaskHistoryPanel";
import { TaskRunPanel } from "@/components/TaskRunPanel";
import { useSession } from "@/components/SessionGate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { App, Select } from "@/components/ui/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { canDropOnExplorerGroup } from "@/lib/editorAccess";
import { clampPage, pageSlice } from "@/lib/pagination";
import {
  evictQueryCache,
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCache,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { formatInZone } from "@/lib/runDisplay";
import {
  hasTaskPermission,
  isGlobalAdmin,
  isSessionEnding,
  type TaskPermission,
} from "@/lib/session";
import { downloadTaskExport } from "@/lib/taskTransfer";
import {
  buildExplorerTree,
  oneTaskWithFolder,
  statusToneClass,
  taskEnabledPatch,
  taskStatusTone,
  withTaskFolder,
  type ExplorerFolder,
  type ExplorerTask,
} from "@/lib/taskWorkspace";
import { cn } from "@/lib/utils";
import { useDelayedFlag } from "@/lib/useDelayedFlag";

type TaskRow = ExplorerTask & {
  concurrency: number;
  is_enabled?: boolean;
  published?: boolean;
  schedule_timezone?: string | null;
  schedule_next_run_at?: string | null;
  permissions?: TaskPermission[];
};

const DISABLE_TASK_CONFIRM =
  "Disable this task? Runners won't see it, external API/triggers will be rejected, and schedules will pause.";

type FolderRow = ExplorerFolder & { task_count?: number };

type TaskSchedule = {
  enabled: boolean;
  cron: string | null;
  daily_time: string | null;
  timezone: string | null;
};

function readTaskSchedule(body: unknown): TaskSchedule | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  return {
    enabled: record.enabled === true,
    cron: typeof record.cron === "string" ? record.cron : null,
    daily_time: typeof record.daily_time === "string" ? record.daily_time : null,
    timezone: typeof record.timezone === "string" ? record.timezone : null,
  };
}

function scheduleLabel(schedule: TaskSchedule | null): string {
  if (!schedule || !schedule.enabled) return "Manual";
  const zone = schedule.timezone?.trim() || "UTC";
  if (schedule.cron) return `${schedule.cron} · ${zone}`;
  if (schedule.daily_time) return `Daily ${schedule.daily_time} · ${zone}`;
  return `Scheduled · ${zone}`;
}

type TaskDetail = {
  id: number;
  name: string;
  description: string | null;
  concurrency: number;
  is_enabled: boolean;
  published: boolean;
  folder_id: number | null;
  folder_name: string | null;
  permissions: TaskPermission[];
  schedule_enabled: boolean;
  schedule_next_run_at: string | null;
  schedule_timezone: string | null;
  latest_run: { id: number; status: string; created_at: string | null } | null;
};

export type WorkspaceTab = "run" | "history" | "design";

const FOLDER_PAGE_SIZE = 10;
const EXPLORER_WIDTH_KEY = "taskops.explorer.width";
const EXPLORER_MIN_WIDTH = 200;
const EXPLORER_DEFAULT_WIDTH = 260;

/**
 * The explorer may never take more than 32% of the viewport, so the task
 * workspace always keeps a usable width even after a viewport shrink.
 */
function explorerMaxWidth(): number {
  if (typeof window === "undefined") return 360;
  return Math.max(EXPLORER_MIN_WIDTH, Math.min(360, Math.floor(window.innerWidth * 0.32)));
}

function clampExplorerWidth(value: number): number {
  return Math.min(Math.max(Math.round(value), EXPLORER_MIN_WIDTH), explorerMaxWidth());
}

function subscribeToMobileViewport(onChange: () => void): () => void {
  const query = window.matchMedia("(max-width: 767px)");
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function mobileViewportSnapshot(): boolean {
  return window.matchMedia("(max-width: 767px)").matches;
}

function serverViewportSnapshot(): boolean {
  return false;
}

function subscribeToViewportResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function explorerMaxWidthSnapshot(): number {
  return explorerMaxWidth();
}

function serverExplorerMaxWidthSnapshot(): number {
  return 360;
}

function parseTab(value: string | undefined): WorkspaceTab {
  switch (value) {
    case "history":
    case "runs":
      return "history";
    case "design":
      return "design";
    default:
      return "run";
  }
}

export function TaskWorkspace() {
  const { me } = useSession();
  const schedulerPaused = me?.scheduler_paused?.paused === true;
  const router = useRouter();
  const pathname = usePathname();
  const params = useParams<{ id?: string | string[] }>();
  const searchParams = useSearchParams();
  const { requestNavigate } = useLeaveGuard();
  const { message } = App.useApp();
  const admin = isGlobalAdmin(me);
  const pathTask = /^\/tasks\/([^/]+)\/?$/.exec(pathname);
  const paramTask = Array.isArray(params?.id) ? params.id[0] : params?.id;
  const queryTask = searchParams.get("task") ?? undefined;
  const rawTaskId = pathTask ? safeDecode(pathTask[1]) : (paramTask ?? queryTask);
  const numericTaskId = rawTaskId ? Number.parseInt(rawTaskId, 10) : null;
  const rawFolderId = searchParams.get("folder") ?? undefined;
  const rawTab = searchParams.get("tab") ?? undefined;
  const selectedFolderId =
    rawFolderId === undefined || rawFolderId === "" || Number.isNaN(Number(rawFolderId))
      ? null
      : Number(rawFolderId);
  const requestedTab = parseTab(rawTab);

  const [tasks, setTasks] = useState<TaskRow[]>(
    () => getQueryCache<TaskRow[]>("dags:list") ?? [],
  );
  const [folders, setFolders] = useState<FolderRow[]>(
    () => getQueryCache<FolderRow[]>("folders:list") ?? [],
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<TaskRow[]>("dags:list") === undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  // The explorer state belongs to the reader: only the collapse/expand buttons
  // change it. Selecting a tab or another task must not resize the workspace
  // under them.
  const [desktopExplorerCollapsed, setDesktopExplorerCollapsed] = useState(false);
  const [mobileExplorerOpen, setMobileExplorerOpen] = useState(false);
  const isMobile = useSyncExternalStore(
    subscribeToMobileViewport,
    mobileViewportSnapshot,
    serverViewportSnapshot,
  );
  const explorerMax = useSyncExternalStore(
    subscribeToViewportResize,
    explorerMaxWidthSnapshot,
    serverExplorerMaxWidthSnapshot,
  );
  const explorerCollapsed = isMobile ? !mobileExplorerOpen : desktopExplorerCollapsed;
  const [explorerWidth, setExplorerWidth] = useState(EXPLORER_DEFAULT_WIDTH);
  const [resizingExplorer, setResizingExplorer] = useState(false);
  const [folderAccess, setFolderAccess] = useState<{ id: number; name: string } | null>(null);
  const explorerDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const explorerWidthRef = useRef(EXPLORER_DEFAULT_WIDTH);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const validTaskId =
    numericTaskId !== null && !Number.isNaN(numericTaskId) ? numericTaskId : null;
  const [detail, setDetail] = useState<TaskDetail | null>(() =>
    validTaskId !== null
      ? (getQueryCache<TaskDetail>(`task-detail:${validTaskId}`) ?? null)
      : null,
  );
  const [schedule, setSchedule] = useState<TaskSchedule | null>(() =>
    validTaskId !== null
      ? (getQueryCache<TaskSchedule>(`task-schedule:${validTaskId}`) ?? null)
      : null,
  );
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailErrorState, setDetailErrorState] = useState<{
    taskId: number;
    message: string;
  } | null>(null);
  const [folderDialog, setFolderDialog] = useState<
    { mode: "create" } | { mode: "rename"; folder: { id: number; name: string } } | null
  >(null);
  const [folderName, setFolderName] = useState("");
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderToDelete, setFolderToDelete] = useState<{ id: number; name: string } | null>(null);
  const [folderDeleting, setFolderDeleting] = useState(false);
  const [tab, setTab] = useState<WorkspaceTab>(requestedTab);
  const [runMounted, setRunMounted] = useState(requestedTab === "run");
  const [historyMounted, setHistoryMounted] = useState(requestedTab === "history");
  const [designMounted, setDesignMounted] = useState(requestedTab === "design");
  const [designDirty, setDesignDirty] = useState(false);
  const [viewRunId, setViewRunId] = useState<number | null>(null);
  const [accessOpen, setAccessOpen] = useState(false);
  const [taskSettingsOpen, setTaskSettingsOpen] = useState(false);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [disableConfirmOpen, setDisableConfirmOpen] = useState(false);
  const [detailToken, setDetailToken] = useState(0);
  const loadedTaskId = useRef<number | null>(detail?.id ?? null);
  const detailSeq = useRef(0);
  const listSeq = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailError =
    validTaskId !== null && detailErrorState?.taskId === validTaskId
      ? detailErrorState.message
      : null;
  const cachedDetailForRoute =
    validTaskId !== null ? getQueryCache<TaskDetail>(`task-detail:${validTaskId}`) : undefined;
  const cachedScheduleForRoute =
    validTaskId !== null ? getQueryCache<TaskSchedule>(`task-schedule:${validTaskId}`) : undefined;
  const displayedDetail =
    validTaskId === null
      ? null
      : detailError !== null
        ? null
        : cachedDetailForRoute ?? detail;
  const displayedSchedule =
    displayedDetail === null
      ? null
      : cachedDetailForRoute && displayedDetail.id === cachedDetailForRoute.id
        ? (cachedScheduleForRoute ?? (detail?.id === cachedDetailForRoute.id ? schedule : null))
        : schedule;
  const showExplorerSkeleton = useDelayedFlag(loading && tasks.length === 0, 180);
  const showDetailSkeleton = useDelayedFlag(detailLoading && displayedDetail === null, 180);
  const showDetailProgress = useDelayedFlag(detailLoading && displayedDetail !== null, 180);

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createConcurrency, setCreateConcurrency] = useState(1);
  const [createFolderId, setCreateFolderId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importFolderId, setImportFolderId] = useState<number | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [draggingTaskId, setDraggingTaskId] = useState<number | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (isSessionEnding()) {
      setLoading(false);
      return;
    }
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = listSeq.current + 1;
    listSeq.current = seq;
    const epoch = getQueryCacheEpoch();
    const hasCached = getQueryCache<TaskRow[]>("dags:list") !== undefined;
    if (!hasCached) setLoading(true);
    setError(null);
    try {
      const [taskResponse, folderResponse] = await Promise.all([
        apiFetch("/dags", { signal: controller.signal }),
        apiFetch("/folders", { signal: controller.signal }),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const folderBody: unknown = await folderResponse.json().catch(() => null);
      if (seq !== listSeq.current) return;
      if (!taskResponse.ok) {
        invalidateQueryCacheForStatus("dags:list", taskResponse.status);
        setTasks([]);
        setError(explain(taskBody, taskResponse.status));
        return;
      }
      if (!Array.isArray(taskBody)) {
        setTasks([]);
        setError("Task list has an unexpected format");
        return;
      }
      const nextTasks = taskBody as TaskRow[];
      const nextFolders = folderResponse.ok && Array.isArray(folderBody) ? (folderBody as FolderRow[]) : null;
      setQueryCache("dags:list", nextTasks, { epoch });
      setTasks(nextTasks);
      if (nextFolders !== null) {
        setQueryCache("folders:list", nextFolders, { epoch });
        setFolders(nextFolders);
      } else if (!folderResponse.ok) {
        invalidateQueryCacheForStatus("folders:list", folderResponse.status);
      }
    } catch (cause: unknown) {
      if (seq !== listSeq.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setTasks([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      if (seq === listSeq.current) setLoading(false);
    }
  }, [setTasks, setFolders, setLoading, setError]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      listAbortRef.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setTab(requestedTab);
      if (requestedTab === "run") setRunMounted(true);
      if (requestedTab === "history") setHistoryMounted(true);
      if (requestedTab === "design") {
        setDesignMounted(true);
      } else {
        setDesignMounted(false);
        setDesignDirty(false);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [requestedTab]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const seq = detailSeq.current + 1;
    detailSeq.current = seq;
    const epoch = getQueryCacheEpoch();
    const timer = window.setTimeout(() => {
      void loadDetail();
    }, 0);

    function applyTaskSwitch(next: TaskDetail) {
      if (loadedTaskId.current !== next.id) {
        loadedTaskId.current = next.id;
        // A task switch starts with an empty console and fresh tab mounts.
        // The reader either runs the task or opens a run from History.
        setViewRunId(null);
        setDesignDirty(false);
        setTaskSettingsOpen(false);
        setDisableConfirmOpen(false);
        const nextTab = requestedTab;
        const nextCanDesign =
          admin || hasTaskPermission(next.permissions, "task.edit");
        const nextEffectiveTab: WorkspaceTab =
          nextTab === "design" && !nextCanDesign ? "run" : nextTab;
        setTab(nextTab);
        setRunMounted(nextEffectiveTab === "run");
        setHistoryMounted(nextEffectiveTab === "history");
        setDesignMounted(nextEffectiveTab === "design");
      }
    }

    async function loadDetail() {
      if (isSessionEnding()) {
        if (seq === detailSeq.current) setDetailLoading(false);
        return;
      }
      if (validTaskId === null) {
        loadedTaskId.current = null;
        setDetail(null);
        setViewRunId(null);
        setSchedule(null);
        setDetailErrorState(null);
        setDetailLoading(false);
        setDesignDirty(false);
        setDesignMounted(false);
        setRunMounted(false);
        setHistoryMounted(false);
        return;
      }
      const targetId = validTaskId;
      const detailCacheKey = `task-detail:${targetId}`;
      const scheduleCacheKey = `task-schedule:${targetId}`;
      const cachedNext = getQueryCache<TaskDetail>(detailCacheKey);
      const cachedNextSchedule = getQueryCache<TaskSchedule>(scheduleCacheKey);
      if (cachedNext) {
        setDetail(cachedNext);
        setSchedule(cachedNextSchedule ?? null);
        setDetailErrorState(null);
        applyTaskSwitch(cachedNext);
      } else {
        setDetailErrorState((current) =>
          current && current.taskId === targetId ? null : current,
        );
      }
      // Keep the previous task visible while an uncached task loads
      // (stale-while-revalidate). The route mismatch already releases its
      // Design lease and the thin progress bar appears only when slow.
      setDetailLoading(true);
      try {
        const [response, scheduleResponse] = await Promise.all([
          apiFetch(`/dags/${targetId}`, { signal: controller.signal }),
          apiFetch(`/dags/${targetId}/schedule`, { signal: controller.signal }),
        ]);
        const body: unknown = await response.json().catch(() => null);
        const scheduleBody: unknown = await scheduleResponse.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok) {
          invalidateQueryCacheForStatus(detailCacheKey, response.status);
          invalidateQueryCacheForStatus(scheduleCacheKey, response.status);
          if (seq !== detailSeq.current) return;
          loadedTaskId.current = null;
          setDetail(null);
          setSchedule(null);
          setDetailErrorState({ taskId: targetId, message: explain(body, response.status) });
          return;
        }
        const next = readDetail(body);
        if (!next) {
          if (seq !== detailSeq.current) return;
          loadedTaskId.current = null;
          setDetail(null);
          setDetailErrorState({ taskId: targetId, message: "Task response has an unexpected format" });
          return;
        }
        const nextSchedule = scheduleResponse.ok ? readTaskSchedule(scheduleBody) : null;
        // Write to the actual resource key even if the user switched again,
        // guarded by session epoch so cross-user writes can never happen.
        setQueryCache(detailCacheKey, next, { epoch });
        if (scheduleResponse.ok) {
          setQueryCache(scheduleCacheKey, nextSchedule, { epoch });
        } else {
          invalidateQueryCacheForStatus(scheduleCacheKey, scheduleResponse.status);
        }
        if (seq !== detailSeq.current) return;
        setDetailErrorState(null);
        setDetail(next);
        setSchedule(nextSchedule);
        applyTaskSwitch(next);
      } catch (cause: unknown) {
        if (cancelled || seq !== detailSeq.current) return;
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        loadedTaskId.current = null;
        setDetail(null);
        setDetailErrorState({
          taskId: targetId,
          message: cause instanceof Error ? cause.message : "Request failed",
        });
      } finally {
        if (!cancelled && seq === detailSeq.current) setDetailLoading(false);
      }
    }

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [admin, validTaskId, requestedTab, detailToken]);

  useEffect(() => {
    explorerWidthRef.current = explorerWidth;
  }, [explorerWidth]);

  useEffect(() => {
    // Restore the persisted width after hydration: the server has no
    // localStorage, so the default width is what it renders first.
    const stored = Number.parseInt(window.localStorage.getItem(EXPLORER_WIDTH_KEY) ?? "", 10);
    if (Number.isFinite(stored) && stored > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExplorerWidth(clampExplorerWidth(stored));
    }
    function onViewportResize() {
      setExplorerWidth((width) => clampExplorerWidth(width));
    }
    window.addEventListener("resize", onViewportResize);
    return () => window.removeEventListener("resize", onViewportResize);
  }, []);

  useEffect(() => {
    if (!resizingExplorer) return;
    const previousUserSelect = document.body.style.userSelect;
    const previousCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    function onPointerMove(event: PointerEvent) {
      const drag = explorerDrag.current;
      if (!drag) return;
      const next = clampExplorerWidth(drag.startWidth + event.clientX - drag.startX);
      explorerWidthRef.current = next;
      setExplorerWidth(next);
    }
    function stopResize() {
      explorerDrag.current = null;
      setResizingExplorer(false);
      window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(explorerWidthRef.current));
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopResize);
    window.addEventListener("pointercancel", stopResize);
    return () => {
      document.body.style.userSelect = previousUserSelect;
      document.body.style.cursor = previousCursor;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopResize);
      window.removeEventListener("pointercancel", stopResize);
    };
  }, [resizingExplorer]);

  function startExplorerResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (isMobile) return;
    event.preventDefault();
    explorerDrag.current = { startX: event.clientX, startWidth: explorerWidth };
    setResizingExplorer(true);
  }

  function resetExplorerWidth() {
    setExplorerWidth(EXPLORER_DEFAULT_WIDTH);
    explorerWidthRef.current = EXPLORER_DEFAULT_WIDTH;
    window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(EXPLORER_DEFAULT_WIDTH));
  }

  function resizeExplorerWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>) {
    const max = explorerMaxWidth();
    let next = explorerWidth;
    if (event.key === "ArrowLeft") next -= 16;
    else if (event.key === "ArrowRight") next += 16;
    else if (event.key === "Home") next = EXPLORER_MIN_WIDTH;
    else if (event.key === "End") next = max;
    else return;
    event.preventDefault();
    const clamped = clampExplorerWidth(next);
    setExplorerWidth(clamped);
    explorerWidthRef.current = clamped;
    window.localStorage.setItem(EXPLORER_WIDTH_KEY, String(clamped));
  }

  function collapseExplorer() {
    if (isMobile) setMobileExplorerOpen(false);
    else setDesktopExplorerCollapsed(true);
  }

  function expandExplorer() {
    if (isMobile) setMobileExplorerOpen(true);
    else setDesktopExplorerCollapsed(false);
  }

  const canCreateFolderIds = folders
    .filter((folder) => folder.can_create_task === true)
    .map((folder) => folder.id);
  const canCreateTask = admin || canCreateFolderIds.length > 0;
  const selectedFolderWritable =
    selectedFolderId !== null &&
    (admin ||
      folders.find((folder) => folder.id === selectedFolderId)?.can_create_task === true);
  const defaultActionFolderId = selectedFolderWritable ? selectedFolderId : null;
  const canDesign = admin || hasTaskPermission(displayedDetail?.permissions, "task.edit");
  const canCompareVersions =
    admin ||
    canDesign ||
    hasTaskPermission(displayedDetail?.permissions, "task.view_dag");
  const canTrigger = admin || hasTaskPermission(displayedDetail?.permissions, "task.trigger");
  const canCancel = admin || hasTaskPermission(displayedDetail?.permissions, "task.cancel");
  const canDownloadArtifacts =
    admin || hasTaskPermission(displayedDetail?.permissions, "task.download_artifacts");
  const canAccess = admin || hasTaskPermission(displayedDetail?.permissions, "task.manage_access");

  const detailIsCurrent =
    displayedDetail !== null &&
    validTaskId !== null &&
    displayedDetail.id === validTaskId;
  const effectiveTab: WorkspaceTab = tab === "design" && !canDesign ? "run" : tab;
  const visibleRun = runMounted || effectiveTab === "run";
  const visibleHistory = historyMounted || effectiveTab === "history";
  const tree = useMemo(
    () => buildExplorerTree(tasks, folders, keyword),
    [tasks, folders, keyword],
  );
  // While a task is in flight, keep an Unassigned target reachable for admins
  // even when every task currently sits inside a folder. Non-admins never get
  // a synthetic Unassigned drop target.
  const dragTree = useMemo(() => {
    if (draggingTaskId === null || !admin) return tree;
    if (tree.some((group) => group.id === null)) return tree;
    return [...tree, { id: null, name: "Unassigned", canCreateTask: false, tasks: [] }];
  }, [tree, draggingTaskId, admin]);
  const draggingTask =
    draggingTaskId === null
      ? null
      : tasks.find((task) => task.id === draggingTaskId) ?? null;
  const draggingFolderId = draggingTask?.folder_id ?? null;

  function canDragTask(task: ExplorerTask & { permissions?: TaskPermission[] }): boolean {
    return admin || hasTaskPermission(task.permissions, "task.edit");
  }

  function groupKey(group: { id: number | null }): string {
    return group.id === null ? "unassigned" : String(group.id);
  }

  function onTaskDragStart(
    event: DragEvent<HTMLAnchorElement>,
    task: ExplorerTask & { permissions?: TaskPermission[] },
  ) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(task.id));
    setDraggingTaskId(task.id);
  }

  function onTaskDragEnd() {
    setDraggingTaskId(null);
    setDragOverGroup(null);
  }

  function onGroupDragOver(
    event: DragEvent<HTMLDivElement>,
    group: { id: number | null; canCreateTask: boolean },
    key: string,
  ) {
    if (draggingTaskId === null) return;
    if (!canDropOnExplorerGroup(group, admin, draggingFolderId)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverGroup !== key) setDragOverGroup(key);
  }

  function onGroupDragLeave(event: DragEvent<HTMLDivElement>, key: string) {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    if (dragOverGroup === key) setDragOverGroup(null);
  }

  function onGroupDrop(
    event: DragEvent<HTMLDivElement>,
    group: { id: number | null; canCreateTask: boolean },
  ) {
    if (!canDropOnExplorerGroup(group, admin, draggingFolderId)) return;
    event.preventDefault();
    const taskId = Number.parseInt(event.dataTransfer.getData("text/plain"), 10);
    setDragOverGroup(null);
    setDraggingTaskId(null);
    if (!Number.isInteger(taskId)) return;
    void moveTaskToFolder(taskId, group.id);
  }

  async function moveTaskToFolder(taskId: number, folderId: number | null) {
    const task = tasks.find((row) => row.id === taskId);
    if (!task || task.folder_id === folderId) return;
    const previous = task.folder_id;
    const previousName = task.folder_name ?? null;
    const nextName =
      folderId === null ? null : folders.find((folder) => folder.id === folderId)?.name ?? null;
    const previousDetailName =
      detail && detail.id === taskId ? detail.folder_name : undefined;
    const rollback = () => {
      setTasks((rows) => withTaskFolder(rows, taskId, previous, previousName));
      setDetail((current) =>
        oneTaskWithFolder(current, taskId, previous, previousDetailName ?? null),
      );
    };
    setTasks((rows) => withTaskFolder(rows, taskId, folderId, nextName));
    // The header badge beside the task name reads from detail, not the
    // explorer list, so move it in the same optimistic update.
    setDetail((current) => oneTaskWithFolder(current, taskId, folderId, nextName));
    try {
      const response = await apiFetch(`/dags/${taskId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folder_id: folderId, concurrency: task.concurrency }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        rollback();
        message.error(explain(body, response.status));
        return;
      }
      const folderName =
        folderId === null
          ? "Unassigned"
          : folders.find((folder) => folder.id === folderId)?.name ?? "folder";
      message.success(`"${task.name}" moved to ${folderName}`);
      evictQueryCache(`task-detail:${taskId}`);
      invalidateQueryCache(["dags:list", "folders:list", "dashboard:"]);
      void load();
    } catch (cause: unknown) {
      rollback();
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function setTaskEnabled(next: boolean) {
    const target = displayedDetail;
    if (!target || togglingEnabled) return;
    const epoch = getQueryCacheEpoch();
    setTogglingEnabled(true);
    try {
      const response = await apiFetch(`/dags/${target.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(taskEnabledPatch(next)),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const saved = readDetail(body);
      if (saved) {
        setQueryCache(`task-detail:${target.id}`, saved, { epoch });
        setDetail(saved);
      } else {
        evictQueryCache(`task-detail:${target.id}`);
        setDetail((current) =>
          current && current.id === target.id ? { ...current, is_enabled: next } : current,
        );
      }
      evictQueryCache(`task-schedule:${target.id}`);
      invalidateQueryCache(["dags:list", "dashboard:"]);
      setTasks((rows) =>
        rows.map((row) =>
          row.id === target.id
            ? {
                ...row,
                is_enabled: next,
                schedule_enabled: saved?.schedule_enabled ?? (next ? row.schedule_enabled : false),
                schedule_next_run_at: saved?.schedule_next_run_at ?? null,
              }
            : row,
        ),
      );
      setDisableConfirmOpen(false);
      message.success(next ? "Task enabled" : "Task disabled");
      void load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setTogglingEnabled(false);
    }
  }

  function openFolder(id: number) {
    if (id === selectedFolderId && numericTaskId === null) return;
    requestNavigate(`/tasks?folder=${id}`);
  }

  function applyTab(next: WorkspaceTab) {
    if (next === "design") {
      setDesignMounted(true);
    } else {
      // Unmount the canvas and clear its dirty marker as soon as the guard
      // lets the tab switch through, so no discarded edits linger on the tab.
      setDesignMounted(false);
      setDesignDirty(false);
    }
    if (next === "run") setRunMounted(true);
    if (next === "history") setHistoryMounted(true);
    setTab(next);
    if (numericTaskId !== null) {
      router.replace(`/tasks/${numericTaskId}?tab=${next}`, { scroll: false });
    }
  }

  function selectTab(next: WorkspaceTab) {
    if (next === "design") {
      applyTab(next);
      return;
    }
    if (effectiveTab === "design" && numericTaskId !== null) {
      requestNavigate(`/tasks/${numericTaskId}?tab=${next}`, () => applyTab(next));
      return;
    }
    applyTab(next);
  }

  function openRunDetail(id: number) {
    router.push(`/runs/${id}`);
  }

  function openCreateFolder() {
    setFolderName("");
    setFolderDialog({ mode: "create" });
  }

  function openRenameFolder(folder: { id: number; name: string }) {
    setFolderName(folder.name);
    setFolderDialog({ mode: "rename", folder });
  }

  async function submitFolder() {
    if (!folderDialog || folderSaving) return;
    const name = folderName.trim();
    if (!name) {
      message.error("Enter a folder name");
      return;
    }
    setFolderSaving(true);
    try {
      const create = folderDialog.mode === "create";
      const response = await apiFetch(
        create ? "/folders" : `/folders/${folderDialog.folder.id}`,
        {
          method: create ? "POST" : "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        },
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success(create ? "Folder created" : "Folder renamed");
      setFolderDialog(null);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setFolderSaving(false);
    }
  }

  async function removeFolder() {
    if (!folderToDelete || folderDeleting) return;
    setFolderDeleting(true);
    try {
      const response = await apiFetch(`/folders/${folderToDelete.id}`, { method: "DELETE" });
      const body: unknown = response.status === 204 ? null : await response.json().catch(() => null);
      if (!response.ok && response.status !== 204) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("Folder deleted");
      if (selectedFolderId === folderToDelete.id) requestNavigate("/tasks");
      setFolderToDelete(null);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setFolderDeleting(false);
    }
  }

  function openImport(folderId: number | null) {
    setImportFolderId(folderId);
    setImportOpen(true);
  }

  async function exportCurrentTask() {
    if (!displayedDetail) return;
    try {
      await downloadTaskExport(displayedDetail.id, displayedDetail.name);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Export failed");
    }
  }

  function startCreate(folder?: number | null) {
    setCreateName("");
    setCreateDescription("");
    setCreateConcurrency(1);
    setCreateFolderId(
      folder === null || folder === undefined
        ? admin
          ? ""
          : String(canCreateFolderIds[0] ?? "")
        : String(folder),
    );
    setCreateOpen(true);
  }

  async function createTask() {
    if (creating) return;
    const name = createName.trim();
    if (!name) {
      message.error("Enter a task name");
      return;
    }
    if (!Number.isInteger(createConcurrency) || createConcurrency < 1) {
      message.error("Concurrency must be an integer of at least 1");
      return;
    }
    if (!admin && createFolderId === "") {
      message.error("Choose a folder where you have task.edit");
      return;
    }
    setCreating(true);
    try {
      const response = await apiFetch("/dags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          concurrency: createConcurrency,
          description: createDescription.trim() || null,
          folder_id: createFolderId === "" ? null : Number.parseInt(createFolderId, 10),
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const createdId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      setCreateOpen(false);
      message.success("Task created");
      if (createdId === null) {
        await load();
        return;
      }
      requestNavigate(`/tasks/${createdId}?tab=design`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="relative flex min-h-0 w-full min-w-0 flex-1">
      {isMobile && !explorerCollapsed ? (
        <div
          aria-hidden="true"
          onClick={collapseExplorer}
          className="fixed inset-x-0 bottom-0 top-[52px] z-30 bg-black/40"
        />
      ) : null}

      {explorerCollapsed ? (
        isMobile ? (
          <button
            type="button"
            aria-label="Expand explorer"
            onClick={expandExplorer}
            className="fixed left-2 top-[60px] z-30 inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-xs font-medium text-fg-secondary shadow-sm outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <PanelLeftOpen className="size-4" aria-hidden="true" />
            Explorer
          </button>
        ) : (
          <aside className="flex h-full w-10 shrink-0 flex-col items-center border-r border-border bg-surface py-2">
            <button
              type="button"
              aria-label="Expand explorer"
              onClick={expandExplorer}
              className="grid size-8 place-items-center rounded-lg text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <PanelLeftOpen className="size-4" aria-hidden="true" />
            </button>
            <span className="mt-1.5 text-xs tracking-wide text-fg-muted [writing-mode:vertical-rl]">
              Explorer
            </span>
          </aside>
        )
      ) : (
        <aside
          aria-label="Task explorer"
          style={{ width: isMobile ? "min(280px, 85vw)" : explorerWidth }}
          className={cn(
            "z-40 flex h-full min-h-0 shrink-0 flex-col bg-surface",
            isMobile
              ? "fixed bottom-0 left-0 top-[52px] border-r border-border shadow-2xl"
              : "relative border-r border-border",
          )}
        >
          <div className="flex shrink-0 flex-col gap-2.5 border-b border-border px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              {canCreateTask || admin ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      data-testid="explorer-new-menu-trigger"
                      className="h-8 gap-1.5 px-3 text-[13px] font-medium"
                    >
                      <Plus className="size-4" aria-hidden="true" />
                      New
                      <ChevronDown className="size-3.5 opacity-80" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    sideOffset={6}
                    collisionPadding={8}
                    className="w-56"
                    data-testid="explorer-new-menu"
                  >
                    {canCreateTask ? (
                      <>
                        <DropdownMenuItem
                          className="items-start gap-2.5 px-2.5 py-2"
                          onSelect={() => {
                            if (isMobile) setMobileExplorerOpen(false);
                            startCreate(defaultActionFolderId);
                          }}
                        >
                          <Plus className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                          <span className="flex min-w-0 flex-col">
                            <span className="text-[13px] font-medium leading-5 text-foreground">
                              New task
                            </span>
                            <span className="text-xs leading-4 text-fg-muted">
                              Blank workflow
                            </span>
                          </span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="items-start gap-2.5 px-2.5 py-2"
                          onSelect={() => {
                            if (isMobile) setMobileExplorerOpen(false);
                            openImport(defaultActionFolderId);
                          }}
                        >
                          <Upload
                            className="mt-0.5 size-4 shrink-0 text-fg-secondary"
                            aria-hidden="true"
                          />
                          <span className="flex min-w-0 flex-col">
                            <span className="text-[13px] font-medium leading-5 text-foreground">
                              Import JSON
                            </span>
                            <span className="text-xs leading-4 text-fg-muted">
                              From exported file
                            </span>
                          </span>
                        </DropdownMenuItem>
                      </>
                    ) : null}
                    {canCreateTask && admin ? <DropdownMenuSeparator /> : null}
                    {admin ? (
                      <DropdownMenuItem
                        className="items-start gap-2.5 px-2.5 py-2"
                        onSelect={() => {
                          if (isMobile) setMobileExplorerOpen(false);
                          openCreateFolder();
                        }}
                      >
                        <FolderPlus
                          className="mt-0.5 size-4 shrink-0 text-fg-secondary"
                          aria-hidden="true"
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="text-[13px] font-medium leading-5 text-foreground">
                            New folder
                          </span>
                          <span className="text-xs leading-4 text-fg-muted">
                            Group tasks
                          </span>
                        </span>
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="pl-1 text-[13px] font-semibold text-fg-secondary">Tasks</span>
              )}
              <button
                type="button"
                aria-label="Collapse explorer"
                onClick={collapseExplorer}
                className="ml-auto grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <PanelLeftClose className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="relative min-w-0 w-full">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
                aria-hidden="true"
              />
              <Input
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="Filter tasks…"
                aria-label="Filter tasks"
                className="h-8 w-full rounded-lg border-border bg-surface pl-8 pr-2.5 text-[13px] shadow-sm focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-between gap-1 px-3 pb-1.5 pt-2.5">
            <span className="text-xs font-semibold tracking-wide text-fg-muted">
              Folders
            </span>
            {numericTaskId === null ? (
              <button
                type="button"
                aria-label="Refresh tasks"
                onClick={() => void load()}
                className="grid size-8 place-items-center rounded-lg text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <nav aria-label="Folders and tasks" className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {error ? (
              <div className="px-2 py-3 text-[13px] text-destructive" role="alert">
                {error}
                <button
                  type="button"
                  className="ml-1 underline underline-offset-2 focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={() => void load()}
                >
                  Retry
                </button>
              </div>
            ) : showExplorerSkeleton ? (
              <div className="space-y-2 px-1 py-1">
                {Array.from({ length: 6 }).map((_value, index) => (
                  <Skeleton key={index} className="h-8 w-full rounded-lg" />
                ))}
              </div>
            ) : loading && tasks.length === 0 ? null : tree.length === 0 ? (
              <p className="px-2 py-6 text-center text-[13px] text-fg-muted">No matching tasks.</p>
            ) : (
              dragTree.map((group) => {
                const key = groupKey(group);
                const open = collapsedGroups[key] !== true;
                const dropActive =
                  draggingTaskId !== null &&
                  dragOverGroup === key &&
                  canDropOnExplorerGroup(group, admin, draggingFolderId);
                return (
                  <div
                    key={key}
                    data-drop-folder={key}
                    onDragOver={(event) => onGroupDragOver(event, group, key)}
                    onDragLeave={(event) => onGroupDragLeave(event, key)}
                    onDrop={(event) => onGroupDrop(event, group)}
                    className={cn(
                      "mb-1 rounded-lg ring-1 ring-transparent transition-[background-color,box-shadow] duration-150",
                      dropActive && "bg-primary/5 ring-primary/50",
                    )}
                  >
                    <div
                      data-active={
                        group.id !== null &&
                        group.id === selectedFolderId &&
                        numericTaskId === null
                          ? "true"
                          : undefined
                      }
                      className={cn(
                        "group/row flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] transition-colors",
                        group.id !== null && group.id === selectedFolderId && numericTaskId === null
                          ? "bg-primary/10 font-medium text-primary shadow-sm ring-1 ring-inset ring-primary/15"
                          : "text-fg-secondary hover:bg-surface-2/80",
                      )}
                    >
                      <button
                        type="button"
                        aria-label={`${open ? "Collapse" : "Expand"} ${group.name}`}
                        aria-expanded={open}
                        onClick={() =>
                          setCollapsedGroups((current) => ({ ...current, [key]: open }))
                        }
                        className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        {open ? (
                          <ChevronDown className="size-4" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-4" aria-hidden="true" />
                        )}
                      </button>
                      {group.id === null ? (
                        <span className="flex min-w-0 flex-1 items-center gap-2 font-medium">
                          <Layers className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{group.name}</span>
                          <span className="ml-auto shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-xs tabular-nums leading-4 text-fg-muted">
                            {group.tasks.length}
                          </span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Open folder ${group.name}`}
                          onClick={() => openFolder(group.id as number)}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left font-medium outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 focus-visible:ring-offset-surface"
                        >
                          <Folder className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{group.name}</span>
                          <span className="ml-auto shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-xs tabular-nums leading-4 text-fg-muted">
                            {group.tasks.length}
                          </span>
                        </button>
                      )}
                      {group.id !== null && (admin || group.canCreateTask) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Folder actions for ${group.name}`}
                              className="grid size-7 shrink-0 place-items-center rounded-md text-fg-muted opacity-0 transition-opacity hover:bg-surface-2 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 group-hover/row:opacity-100 data-[state=open]:opacity-100"
                            >
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" className="w-44">
                            {admin || group.canCreateTask ? (
                              <DropdownMenuItem onSelect={() => startCreate(group.id)}>
                                <Plus className="size-3.5" aria-hidden="true" />
                                New task
                              </DropdownMenuItem>
                            ) : null}
                            {admin ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  onSelect={() =>
                                    openRenameFolder({ id: group.id as number, name: group.name })
                                  }
                                >
                                  <Pencil className="size-3.5" aria-hidden="true" />
                                  Rename
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() =>
                                    setFolderAccess({ id: group.id as number, name: group.name })
                                  }
                                >
                                  <KeyRound className="size-3.5" aria-hidden="true" />
                                  Access
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() =>
                                    setFolderToDelete({ id: group.id as number, name: group.name })
                                  }
                                >
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                  Delete folder
                                </DropdownMenuItem>
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </div>
                    {open ? (
                      <ul className="ml-3.5 space-y-0.5 border-l border-border/70 pl-2">
                        {group.tasks.length === 0 ? (
                          <li className="px-2 py-1.5 text-xs text-fg-muted">No tasks</li>
                        ) : (
                          group.tasks.map((task) => (
                            <li key={task.id}>
                              <Link
                                href={`/tasks/${task.id}${
                                  effectiveTab === "run" ? "" : `?tab=${effectiveTab}`
                                }`}
                                aria-label={task.name}
                                aria-current={task.id === numericTaskId ? "page" : undefined}
                                draggable={canDragTask(task)}
                                data-task-id={task.id}
                                onDragStart={(event) => onTaskDragStart(event, task)}
                                onDragEnd={onTaskDragEnd}
                                onClick={(event) => {
                                  if (task.id === numericTaskId) {
                                    event.preventDefault();
                                  }
                                  if (isMobile) setMobileExplorerOpen(false);
                                }}
                                className={cn(
                                  "relative flex min-w-0 items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-2 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-1 focus-visible:ring-offset-surface",
                                  canDragTask(task) && "cursor-grab active:cursor-grabbing",
                                  task.id === numericTaskId
                                    ? "bg-primary/10 font-medium text-primary shadow-sm ring-1 ring-inset ring-primary/15"
                                    : "text-fg-secondary hover:bg-surface-2/80 hover:text-foreground",
                                )}
                              >
                                {task.id === numericTaskId ? (
                                  <span
                                    aria-hidden="true"
                                    className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-primary"
                                  />
                                ) : null}
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    statusToneClass(taskStatusTone(task.latest_run?.status)),
                                  )}
                                />
                                <span className="min-w-0 flex-1 truncate">{task.name}</span>
                                {task.is_enabled === false ? (
                                  <Badge
                                    variant="outline"
                                    data-testid="explorer-task-disabled"
                                    className="ml-auto shrink-0 border-border bg-surface/80 px-1.5 py-0 text-xs font-medium leading-5 text-fg-muted"
                                  >
                                    Disabled
                                  </Badge>
                                ) : task.published && task.schedule_enabled ? (
                                  <span className="ml-auto flex shrink-0 items-center gap-1">
                                    <CalendarClock
                                      className="size-3.5 shrink-0 text-fg-muted"
                                      aria-label="Scheduled"
                                    />
                                    {schedulerPaused ? (
                                      <span
                                        data-testid="task-explorer-paused"
                                        title="Scheduler paused for maintenance"
                                        className="rounded-full border border-amber-300 bg-amber-50 px-1.5 text-xs font-medium leading-5 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                                      >
                                        Paused
                                      </span>
                                    ) : null}
                                  </span>
                                ) : null}
                              </Link>
                            </li>
                          ))
                        )}
                      </ul>
                    ) : null}
                  </div>
                );
              })
            )}
          </nav>
        </aside>
      )}

      {!explorerCollapsed && !isMobile ? (
        <div
          role="separator"
          aria-label="Resize explorer"
          aria-orientation="vertical"
          aria-valuemin={EXPLORER_MIN_WIDTH}
          aria-valuemax={explorerMax}
          aria-valuenow={explorerWidth}
          tabIndex={0}
          onPointerDown={startExplorerResize}
          onDoubleClick={resetExplorerWidth}
          onKeyDown={resizeExplorerWithKeyboard}
          className={cn(
            "group relative z-20 -mx-0.5 w-1 shrink-0 cursor-col-resize touch-none select-none outline-none focus-visible:bg-primary/20",
            resizingExplorer && "bg-primary/20",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-primary/60",
              resizingExplorer && "bg-primary/70",
            )}
          />
        </div>
      ) : null}

      <section className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {showDetailProgress ? (
          <div
            role="progressbar"
            aria-label="Loading task"
            data-testid="task-workspace-loading-bar"
            className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-primary/15"
          >
            <span className="block h-full w-1/3 animate-pulse rounded-full bg-primary" />
          </div>
        ) : null}
        <div
          data-design-active={effectiveTab === "design" && detailIsCurrent ? "true" : undefined}
          className="task-workspace-pane min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-14 md:px-6 md:py-5"
        >
        {numericTaskId === null ? (
          selectedFolderId === null ? (
            <OverviewPane
              tasks={tasks}
              folders={folders}
              loading={loading}
              canCreateTask={canCreateTask}
              canCreateFolder={admin}
              onCreate={() => startCreate()}
              onCreateFolder={openCreateFolder}
            />
          ) : (
            <FolderPane
              key={selectedFolderId ?? "none"}
              folder={folders.find((folder) => folder.id === selectedFolderId) ?? null}
              tasks={tasks.filter((task) => task.folder_id === selectedFolderId)}
              schedulerPaused={schedulerPaused}
              canCreateTask={
                admin ||
                folders.find((folder) => folder.id === selectedFolderId)?.can_create_task === true
              }
            />
          )
        ) : showDetailSkeleton ? (
          <div className="space-y-4">
            <Skeleton className="h-9 w-64" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : detailLoading && displayedDetail === null ? null : detailError ? (
          <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-6">
            <p className="text-sm font-medium text-destructive">Task could not be loaded</p>
            <p className="mt-1 text-sm text-fg-secondary">{detailError}</p>
            <Button className="mt-3" size="sm" onClick={() => setDetailToken((value) => value + 1)}>
              Retry
            </Button>
          </div>
        ) : displayedDetail ? (
          <>
            <PageHeader
              title={displayedDetail.name}
              description={displayedDetail.description ?? undefined}
              tags={
                <div className="flex flex-wrap items-center gap-1.5">
                  {displayedDetail.is_enabled === false ? (
                    <Badge
                      variant="outline"
                      data-testid="task-disabled-badge"
                      className="border-border bg-surface-2 text-[11px] font-medium text-fg-muted"
                    >
                      Disabled
                    </Badge>
                  ) : null}
                  {displayedDetail.published ? null : <Badge variant="outline">Unpublished</Badge>}
                  {displayedDetail.folder_name ? (
                    <span
                      data-testid="task-folder-badge"
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-fg-secondary"
                    >
                      <Folder className="size-3" aria-hidden="true" />
                      {displayedDetail.folder_name}
                    </span>
                  ) : null}
                  <span className="font-mono text-[11px] tabular-nums text-fg-muted">
                    task {displayedDetail.id}
                  </span>
                  <span
                    data-testid="task-schedule"
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-fg-secondary"
                  >
                    <CalendarClock className="size-3" aria-hidden="true" />
                    <span className="font-mono">{scheduleLabel(displayedSchedule)}</span>
                  </span>
                </div>
              }
              extra={
                <div className="flex flex-wrap items-center gap-2">
                  {canDesign ? (
                    <div
                      data-testid="task-enabled-control"
                      className="inline-flex h-8 items-center gap-2 rounded-md border border-border bg-surface px-2.5"
                    >
                      <Power
                        className={cn(
                          "size-3.5",
                          displayedDetail.is_enabled ? "text-fg-secondary" : "text-fg-muted",
                        )}
                        aria-hidden="true"
                      />
                      <button
                        type="button"
                        role="switch"
                        aria-checked={displayedDetail.is_enabled}
                        aria-label="Task enabled"
                        data-testid="task-enabled-switch"
                        disabled={togglingEnabled}
                        onClick={() => {
                          if (togglingEnabled) return;
                          if (displayedDetail.is_enabled) {
                            setDisableConfirmOpen(true);
                          } else {
                            void setTaskEnabled(true);
                          }
                        }}
                        className={cn(
                          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-60",
                          displayedDetail.is_enabled ? "bg-primary" : "bg-zinc-300 dark:bg-zinc-600",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "inline-block size-4 rounded-full bg-white shadow-sm transition-transform",
                            displayedDetail.is_enabled ? "translate-x-4" : "translate-x-0.5",
                          )}
                        />
                      </button>
                      <span
                        data-testid="task-enabled-state"
                        className={cn(
                          "text-xs font-medium",
                          displayedDetail.is_enabled ? "text-fg-secondary" : "text-fg-muted",
                        )}
                      >
                        {displayedDetail.is_enabled ? "Enabled" : "Disabled"}
                      </span>
                    </div>
                  ) : null}
                  {canAccess ? (
                    <Button size="sm" variant="outline" onClick={() => setAccessOpen(true)}>
                      Access
                    </Button>
                  ) : null}
                  {!canDesign ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setTaskSettingsOpen(true)}
                    >
                      <Settings className="size-3.5" aria-hidden="true" />
                      Task settings
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setDetailToken((value) => value + 1);
                      void load();
                    }}
                  >
                    <RefreshCw className={cn("size-3.5", detailLoading && "animate-spin")} aria-hidden="true" />
                    Refresh
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="icon"
                        variant="outline"
                        className="size-8"
                        aria-label="Task actions"
                      >
                        <MoreHorizontal className="size-4" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => void exportCurrentTask()}>
                        <Download className="size-4" aria-hidden="true" />
                        Export JSON
                      </DropdownMenuItem>
                      {canCreateTask ? (
                        <DropdownMenuItem onSelect={() => setCloneOpen(true)}>
                          <Copy className="size-4" aria-hidden="true" />
                          Clone
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              }
              className="mb-4"
            />

            <div
              role="tablist"
              aria-label="Task workspace"
              className="mb-4 flex items-center gap-1 border-b border-border"
            >
              <WorkspaceTabButton active={effectiveTab === "run"} onClick={() => selectTab("run")}>
                Run
              </WorkspaceTabButton>
              <WorkspaceTabButton
                active={effectiveTab === "history"}
                onClick={() => selectTab("history")}
              >
                History
              </WorkspaceTabButton>
              {canDesign ? (
                <WorkspaceTabButton
                  active={effectiveTab === "design"}
                  onClick={() => selectTab("design")}
                >
                  Design
                  {designDirty ? (
                    <span
                      aria-hidden="true"
                      data-testid="design-tab-dirty"
                      className="ml-1.5 inline-block size-1.5 rounded-full bg-amber-500"
                    />
                  ) : null}
                </WorkspaceTabButton>
              ) : null}
              <div className="ml-auto flex items-center gap-2 pb-1 text-[11px] text-fg-muted">
                {displayedDetail.is_enabled !== false &&
                displayedDetail.schedule_enabled &&
                displayedDetail.schedule_next_run_at ? (
                  <span data-testid="task-next-run" className="inline-flex items-center gap-1">
                    <CalendarClock className="size-3.5" aria-hidden="true" />
                    Next{" "}
                    {formatInZone(
                      displayedDetail.schedule_next_run_at,
                      displayedDetail.schedule_timezone ?? "",
                    )}
                    {me?.scheduler_paused?.paused === true ? (
                      <span
                        data-testid="task-header-paused"
                        title="Scheduler paused for maintenance"
                        className="ml-1 inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                      >
                        Paused
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>
            </div>

            {visibleRun ? (
              <div
                data-workspace-tab="run"
                hidden={effectiveTab !== "run"}
                aria-hidden={effectiveTab === "run" ? undefined : "true"}
              >
                <TaskRunPanel
                  key={displayedDetail.id}
                  taskId={displayedDetail.id}
                  published={displayedDetail.published}
                  taskEnabled={displayedDetail.is_enabled}
                  canTrigger={canTrigger}
                  canCancel={canCancel}
                  canDownloadArtifacts={canDownloadArtifacts}
                  viewRunId={viewRunId}
                  refreshToken={detailToken}
                  onViewRun={setViewRunId}
                />
              </div>
            ) : null}
            {visibleHistory ? (
              <div
                data-workspace-tab="history"
                hidden={effectiveTab !== "history"}
                aria-hidden={effectiveTab === "history" ? undefined : "true"}
              >
                <TaskHistoryPanel
                  key={displayedDetail.id}
                  taskId={displayedDetail.id}
                  onViewRun={openRunDetail}
                  active={effectiveTab === "history"}
                  canCompare={canCompareVersions}
                />
              </div>
            ) : null}
            {designMounted && canDesign ? (
              <div
                className={cn(
                  "design-embedded-pane h-[calc(100dvh-14.5rem)] min-h-[520px]",
                  effectiveTab !== "design" && "hidden",
                )}
              >
                <DesignView
                  key={displayedDetail.id}
                  dagId={String(displayedDetail.id)}
                  embedded
                  active={effectiveTab === "design" && requestedTab === "design" && detailIsCurrent}
                  onDirtyChange={setDesignDirty}
                  onTaskUpdated={() => {
                    void load();
                    setDetailToken((value) => value + 1);
                  }}
                />
              </div>
            ) : null}

            {accessOpen ? (
              <TaskAccessDialog
                dagId={displayedDetail.id}
                open
                onOpenChange={(open) => {
                  if (!open) setAccessOpen(false);
                }}
                onSaved={() => setDetailToken((value) => value + 1)}
              />
            ) : null}

            <Dialog
              open={disableConfirmOpen}
              onOpenChange={(open) => {
                if (!open && !togglingEnabled) setDisableConfirmOpen(false);
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Disable task?</DialogTitle>
                  <DialogDescription>{DISABLE_TASK_CONFIRM}</DialogDescription>
                </DialogHeader>
                <DialogBody>
                  <p className="text-sm text-fg-secondary">
                    Existing runs finish normally. Historical runs, logs, versions, and saved
                    schedule rules stay available to editors, so re-enabling needs no re-entry.
                  </p>
                </DialogBody>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={togglingEnabled}
                    onClick={() => setDisableConfirmOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    data-testid="confirm-disable-task"
                    disabled={togglingEnabled}
                    onClick={() => void setTaskEnabled(false)}
                  >
                    {togglingEnabled ? "Disabling…" : "Disable task"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog
              open={taskSettingsOpen && !canDesign}
              onOpenChange={(open) => {
                if (!open) setTaskSettingsOpen(false);
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Task Settings</DialogTitle>
                  <DialogDescription>Failure Alerts</DialogDescription>
                </DialogHeader>
                <DialogBody>
                  <FailureAlertsSettings taskId={String(displayedDetail.id)} allowConfigure={false} />
                </DialogBody>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setTaskSettingsOpen(false)}
                  >
                    Close
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </>
        ) : (
          <EmptyHint title="Task not found" hint="Pick another task in the explorer." />
        )}
        </div>
      </section>

      {folderAccess ? (
        <TaskAccessDialog
          folderId={folderAccess.id}
          folderName={folderAccess.name}
          open
          onOpenChange={(open) => {
            if (!open) setFolderAccess(null);
          }}
          onSaved={() => void load()}
        />
      ) : null}

      <Dialog
        open={folderDialog !== null}
        onOpenChange={(open) => {
          if (!open && !folderSaving) setFolderDialog(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {folderDialog?.mode === "rename" ? "Rename folder" : "New folder"}
            </DialogTitle>
            <DialogDescription>
              {folderDialog?.mode === "rename"
                ? "Rename this folder. Tasks inside it keep their place."
                : "Folders group tasks and carry their own access rules."}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitFolder();
            }}
          >
            <DialogBody>
              <div className="space-y-1.5">
                <Label htmlFor="folder-name">Folder name</Label>
                <Input
                  id="folder-name"
                  autoFocus
                  maxLength={255}
                  placeholder="Folder name"
                  value={folderName}
                  onChange={(event) => setFolderName(event.target.value)}
                />
              </div>
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={folderSaving}
                onClick={() => setFolderDialog(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={folderSaving || folderName.trim() === ""}>
                {folderSaving
                  ? "Saving…"
                  : folderDialog?.mode === "rename"
                    ? "Save name"
                    : "Create folder"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={folderToDelete !== null}
        onOpenChange={(open) => {
          if (!open && !folderDeleting) setFolderToDelete(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete folder?</DialogTitle>
            <DialogDescription>
              Only an empty folder can be deleted. Tasks inside will not be removed; move them
              out first.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="rounded-lg border border-border bg-surface-2/60 px-3 py-2 font-mono text-xs">
              {folderToDelete?.name}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={folderDeleting}
              onClick={() => setFolderToDelete(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={folderDeleting}
              onClick={() => void removeFolder()}
            >
              {folderDeleting ? "Deleting…" : "Delete folder"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {importOpen ? (
        <ImportTaskDialog
          open
          onOpenChange={(open) => {
            if (!open) setImportOpen(false);
          }}
          folders={folders}
          admin={admin}
          defaultFolderId={importFolderId}
          onImported={(taskId) => {
            setImportOpen(false);
            void load();
            requestNavigate(`/tasks/${taskId}?tab=design`);
          }}
        />
      ) : null}

      {cloneOpen && displayedDetail ? (
        <CloneTaskDialog
          open
          onOpenChange={(open) => {
            if (!open) setCloneOpen(false);
          }}
          task={displayedDetail}
          source={displayedDetail.published ? "active" : "draft"}
          folders={folders}
          admin={admin}
          onCloned={(taskId) => {
            setCloneOpen(false);
            void load();
            requestNavigate(`/tasks/${taskId}?tab=design`);
          }}
        />
      ) : null}

      <Dialog open={createOpen} onOpenChange={(open) => (!creating ? setCreateOpen(open) : null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>
              Create a task, then add nodes in Design and publish a version.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void createTask();
            }}
          >
            <DialogBody className="flex flex-col gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-task-name">Name</Label>
              <Input
                id="new-task-name"
                autoFocus
                placeholder="Task name"
                maxLength={255}
                value={createName}
                onChange={(event) => setCreateName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-task-description">Description</Label>
              <textarea
                id="new-task-description"
                placeholder="Description"
                rows={2}
                value={createDescription}
                onChange={(event) => setCreateDescription(event.target.value)}
                className="flex min-h-16 w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] duration-150 placeholder:text-fg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-task-folder">Folder</Label>
              <Select<string>
                id="new-task-folder"
                aria-label="Task folder"
                value={createFolderId}
                options={[
                  ...(admin ? [{ value: "", label: "No folder" }] : []),
                  ...folders
                    .filter((folder) => admin || folder.can_create_task === true)
                    .map((folder) => ({
                      value: String(folder.id),
                      label: folder.name,
                    })),
                ]}
                onChange={(value) => setCreateFolderId(value ?? "")}
                placeholder={admin ? "No folder" : "Select a folder"}
                style={{ width: "100%" }}
              />
              {admin ? null : (
                <p className="text-xs text-fg-muted">
                  A task must be created in a folder where you have task.edit.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-task-concurrency">Concurrency</Label>
              <Input
                id="new-task-concurrency"
                type="number"
                min={1}
                step={1}
                value={createConcurrency}
                onChange={(event) => {
                  const next = Number.parseInt(event.target.value, 10);
                  setCreateConcurrency(Number.isNaN(next) ? 1 : next);
                }}
              />
              <p className="text-xs text-fg-muted">Maximum simultaneous formal runs</p>
            </div>
            </DialogBody>
            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateOpen(false)}
                disabled={creating}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={creating || (!admin && createFolderId === "")}
              >
                {creating ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                Create
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function WorkspaceTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "-mb-px inline-flex h-9 items-center border-b-2 px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
        active
          ? "border-primary text-foreground"
          : "border-transparent text-fg-muted hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function OverviewPane({
  tasks,
  folders,
  loading,
  canCreateTask,
  canCreateFolder,
  onCreate,
  onCreateFolder,
}: {
  tasks: TaskRow[];
  folders: FolderRow[];
  loading: boolean;
  canCreateTask: boolean;
  canCreateFolder: boolean;
  onCreate: () => void;
  onCreateFolder: () => void;
}) {
  const scheduled = tasks.filter((task) => task.published && task.schedule_enabled).length;
  const failing = tasks.filter((task) => task.latest_run?.status === "failed").length;
  return (
    <>
      <PageHeader title="Tasks" />
      <div className="grid gap-3 sm:grid-cols-3">
        <Kpi label="Tasks" value={loading ? "—" : String(tasks.length)} />
        <Kpi label="Folders" value={loading ? "—" : String(folders.length)} />
        <Kpi label="Scheduled" value={loading ? "—" : String(scheduled)} />
      </div>
      {failing > 0 ? (
        <p className="mt-3 text-xs text-destructive">{failing} task(s) last run failed.</p>
      ) : null}
      <div className="mt-6 rounded-xl border border-border bg-card p-6">
        <EmptyHint
          title={tasks.length === 0 ? "No tasks yet" : "Choose a task"}
          hint={
            tasks.length === 0
              ? "Create a folder for this workspace, then add the first task inside it."
              : "The explorer on the left lists folders and tasks. Open a task to run it and read its segmented terminal log."
          }
        />
        {tasks.length === 0 && (canCreateFolder || canCreateTask) ? (
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {canCreateFolder ? (
              <Button variant="outline" onClick={onCreateFolder}>
                <Folder className="size-4" aria-hidden="true" />
                New folder
              </Button>
            ) : null}
            {canCreateTask ? (
              <Button onClick={onCreate}>
                <Plus className="size-4" aria-hidden="true" />
                New task
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}

function FolderPane({
  folder,
  tasks,
  canCreateTask,
  schedulerPaused,
}: {
  folder: FolderRow | null;
  tasks: TaskRow[];
  canCreateTask: boolean;
  schedulerPaused: boolean;
}) {
  const [page, setPage] = useState(1);
  const safePage = clampPage(page, tasks.length, FOLDER_PAGE_SIZE);
  const visibleTasks = pageSlice(tasks, safePage, FOLDER_PAGE_SIZE);
  return (
    <>
      <PageHeader title={folder?.name ?? "Folder"} />
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        {tasks.length === 0 ? (
          <div className="p-10">
            <EmptyHint
              title="No tasks in this folder"
              hint={
                canCreateTask
                  ? "Use + New in the explorer to add or import a task here."
                  : "Ask an editor to add one."
              }
            />
          </div>
        ) : (
          <>
            <ul data-testid="folder-task-list" className="divide-y divide-border">
              {visibleTasks.map((task) => (
                <li key={task.id}>
                  <Link
                    href={`/tasks/${task.id}`}
                    className="flex items-center gap-3 px-4 py-3 outline-none transition-colors hover:bg-surface-2/60 focus-visible:bg-surface-2"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        statusToneClass(taskStatusTone(task.latest_run?.status)),
                      )}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">{task.name}</span>
                        {task.is_enabled === false ? (
                          <Badge
                            variant="outline"
                            className="border-border bg-surface-2 text-[11px] font-medium text-fg-muted"
                          >
                            Disabled
                          </Badge>
                        ) : null}
                        {task.published ? null : <Badge variant="outline">Unpublished</Badge>}
                      </span>
                      <span className="mt-0.5 flex items-center gap-2 text-[11px] text-fg-muted">
                        <span className="font-mono tabular-nums">task {task.id}</span>
                        {task.is_enabled !== false && task.published && task.schedule_enabled ? (
                          <span className="inline-flex items-center gap-1">
                            <CalendarClock className="size-3" aria-hidden="true" />
                            Scheduled
                            {schedulerPaused ? (
                              <span
                                data-testid="task-list-paused"
                                title="Scheduler paused for maintenance"
                                className="rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                              >
                                Paused
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    {task.latest_run ? <StatusTag status={task.latest_run.status} /> : null}
                    <ChevronRight className="size-4 text-fg-muted" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
            <ListPager
              page={safePage}
              total={tasks.length}
              pageSize={FOLDER_PAGE_SIZE}
              disabled={false}
              onChange={setPage}
            />
          </>
        )}
      </div>
    </>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <p className="text-[11px] tracking-wide text-fg-muted">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

function readDetail(raw: unknown): TaskDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.name !== "string") return null;
  const latest = row.latest_run;
  return {
    id: row.id,
    name: row.name,
    description: typeof row.description === "string" ? row.description : null,
    concurrency: typeof row.concurrency === "number" ? row.concurrency : 1,
    is_enabled: row.is_enabled !== false,
    published: row.published === true,
    folder_id: typeof row.folder_id === "number" ? row.folder_id : null,
    folder_name: typeof row.folder_name === "string" ? row.folder_name : null,
    permissions: Array.isArray(row.permissions)
      ? (row.permissions.filter((item) => typeof item === "string") as TaskPermission[])
      : [],
    schedule_enabled: row.schedule_enabled === true,
    schedule_next_run_at:
      typeof row.schedule_next_run_at === "string" ? row.schedule_next_run_at : null,
    schedule_timezone: typeof row.schedule_timezone === "string" ? row.schedule_timezone : null,
    latest_run:
      latest && typeof latest === "object" && typeof (latest as { id?: unknown }).id === "number"
        ? {
            id: (latest as { id: number }).id,
            status:
              typeof (latest as { status?: unknown }).status === "string"
                ? (latest as { status: string }).status
                : "queued",
            created_at:
              typeof (latest as { created_at?: unknown }).created_at === "string"
                ? (latest as { created_at: string }).created_at
                : null,
          }
        : null,
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown };
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
