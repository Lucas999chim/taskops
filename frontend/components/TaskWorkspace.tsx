"use client";

import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { DesignView } from "@/components/DesignView";
import { EmptyHint } from "@/components/EmptyHint";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { useSession } from "@/components/SessionGate";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { TaskHistoryPanel } from "@/components/TaskHistoryPanel";
import { TaskRunPanel } from "@/components/TaskRunPanel";
import { Button } from "@/components/ui/button";
import { App } from "@/components/ui/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { useExplorerDnd } from "@/components/workspace/useExplorerDnd";
import { useExplorerResize } from "@/components/workspace/useExplorerResize";
import { useWorkspaceActions } from "@/components/workspace/useWorkspaceActions";
import {
  WorkspaceDialogs,
  WorkspaceDisableTaskDialog,
} from "@/components/workspace/WorkspaceDialogs";
import { WorkspaceExplorer } from "@/components/workspace/WorkspaceExplorer";
import { FolderPane } from "@/components/workspace/WorkspaceFolderPane";
import {
  explain,
  parseTab,
  readDetail,
  readTaskSchedule,
  safeDecode,
  type FolderRow,
  type TaskDetail,
  type TaskRow,
  type TaskSchedule,
  type WorkspaceTab,
} from "@/components/workspace/workspaceHelpers";
import { OverviewPane } from "@/components/workspace/WorkspaceOverviewPane";
import { WorkspaceTaskHeader } from "@/components/workspace/WorkspaceTaskHeader";
import { apiFetch } from "@/lib/api";
import {
  evictQueryCache,
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCache,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import {
  hasTaskPermission,
  isGlobalAdmin,
  isSessionEnding,
} from "@/lib/session";
import { buildExplorerTree, taskEnabledPatch } from "@/lib/taskWorkspace";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
import { cn } from "@/lib/utils";

export type { WorkspaceTab };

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
  const {
    isMobile,
    explorerMax,
    explorerCollapsed,
    explorerWidth,
    resizingExplorer,
    setMobileExplorerOpen,
    startExplorerResize,
    resetExplorerWidth,
    resizeExplorerWithKeyboard,
    collapseExplorer,
    expandExplorer,
  } = useExplorerResize();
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
  const [tab, setTab] = useState<WorkspaceTab>(requestedTab);
  const [runMounted, setRunMounted] = useState(requestedTab === "run");
  const [historyMounted, setHistoryMounted] = useState(requestedTab === "history");
  const [designMounted, setDesignMounted] = useState(requestedTab === "design");
  const [designDirty, setDesignDirty] = useState(false);
  const [viewRunId, setViewRunId] = useState<number | null>(null);
  const [accessOpen, setAccessOpen] = useState(false);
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
      const nextFolders =
        folderResponse.ok && Array.isArray(folderBody) ? (folderBody as FolderRow[]) : null;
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
  const dnd = useExplorerDnd({
    admin,
    tasks,
    folders,
    tree,
    detail,
    setTasks,
    setDetail,
    onReload: load,
    message,
  });
  const actions = useWorkspaceActions({
    admin,
    canCreateFolderIds,
    selectedFolderId,
    displayedDetail,
    onReload: load,
    requestNavigate,
    message,
  });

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

  return (
    <div className="relative flex min-h-0 w-full min-w-0 flex-1">
      <WorkspaceExplorer
        isMobile={isMobile}
        explorerCollapsed={explorerCollapsed}
        explorerWidth={explorerWidth}
        explorerMax={explorerMax}
        resizingExplorer={resizingExplorer}
        admin={admin}
        canCreateTask={canCreateTask}
        defaultActionFolderId={defaultActionFolderId}
        keyword={keyword}
        loading={loading}
        error={error}
        showExplorerSkeleton={showExplorerSkeleton}
        tasks={tasks}
        tree={tree}
        dragTree={dnd.dragTree}
        collapsedGroups={collapsedGroups}
        selectedFolderId={selectedFolderId}
        numericTaskId={numericTaskId}
        effectiveTab={effectiveTab}
        schedulerPaused={schedulerPaused}
        draggingTaskId={dnd.draggingTaskId}
        dragOverGroup={dnd.dragOverGroup}
        draggingFolderId={dnd.draggingFolderId}
        onKeywordChange={setKeyword}
        onCollapseExplorer={collapseExplorer}
        onExpandExplorer={expandExplorer}
        onCloseMobileExplorer={() => setMobileExplorerOpen(false)}
        onStartExplorerResize={startExplorerResize}
        onResetExplorerWidth={resetExplorerWidth}
        onResizeExplorerWithKeyboard={resizeExplorerWithKeyboard}
        onStartCreate={actions.startCreate}
        onOpenImport={actions.openImport}
        onOpenCreateFolder={actions.openCreateFolder}
        onReload={() => void load()}
        onToggleGroup={(key, open) =>
          setCollapsedGroups((current) => ({ ...current, [key]: open }))
        }
        onOpenFolder={openFolder}
        onOpenRenameFolder={actions.openRenameFolder}
        onOpenFolderAccess={actions.setFolderAccess}
        onDeleteFolder={actions.setFolderToDelete}
        canDragTask={dnd.canDragTask}
        onTaskDragStart={dnd.onTaskDragStart}
        onTaskDragEnd={dnd.onTaskDragEnd}
        onGroupDragOver={dnd.onGroupDragOver}
        onGroupDragLeave={dnd.onGroupDragLeave}
        onGroupDrop={dnd.onGroupDrop}
      />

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
                onCreate={() => actions.startCreate()}
                onCreateFolder={actions.openCreateFolder}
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
              <WorkspaceTaskHeader
                displayedDetail={displayedDetail}
                displayedSchedule={displayedSchedule}
                detailLoading={detailLoading}
                schedulerPaused={schedulerPaused}
                canDesign={canDesign}
                canAccess={canAccess}
                canCreateTask={canCreateTask}
                togglingEnabled={togglingEnabled}
                effectiveTab={effectiveTab}
                designDirty={designDirty}
                onDisableConfirm={() => setDisableConfirmOpen(true)}
                onEnableTask={() => void setTaskEnabled(true)}
                onOpenAccess={() => setAccessOpen(true)}
                onRefresh={() => {
                  setDetailToken((value) => value + 1);
                  void load();
                }}
                onExport={() => void actions.exportCurrentTask()}
                onOpenClone={() => actions.setCloneOpen(true)}
                onSelectTab={selectTab}
              />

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

              <WorkspaceDisableTaskDialog
                open={disableConfirmOpen}
                togglingEnabled={togglingEnabled}
                onClose={() => setDisableConfirmOpen(false)}
                onConfirm={() => void setTaskEnabled(false)}
              />
            </>
          ) : (
            <EmptyHint title="Task not found" hint="Pick another task in the explorer." />
          )}
        </div>
      </section>

      <WorkspaceDialogs
        admin={admin}
        folders={folders}
        displayedDetail={displayedDetail}
        folderAccess={actions.folderAccess}
        folderDialog={actions.folderDialog}
        folderName={actions.folderName}
        folderSaving={actions.folderSaving}
        folderToDelete={actions.folderToDelete}
        folderDeleting={actions.folderDeleting}
        importOpen={actions.importOpen}
        importFolderId={actions.importFolderId}
        cloneOpen={actions.cloneOpen}
        createOpen={actions.createOpen}
        createName={actions.createName}
        createDescription={actions.createDescription}
        createConcurrency={actions.createConcurrency}
        createFolderId={actions.createFolderId}
        creating={actions.creating}
        onCloseFolderAccess={() => actions.setFolderAccess(null)}
        onFolderNameChange={actions.setFolderName}
        onCloseFolderDialog={() => actions.setFolderDialog(null)}
        onSubmitFolder={() => void actions.submitFolder()}
        onCloseFolderDelete={() => actions.setFolderToDelete(null)}
        onConfirmDeleteFolder={() => void actions.removeFolder()}
        onCloseImport={() => actions.setImportOpen(false)}
        onImported={(taskId) => {
          actions.setImportOpen(false);
          void load();
          requestNavigate(`/tasks/${taskId}?tab=design`);
        }}
        onCloseClone={() => actions.setCloneOpen(false)}
        onCloned={(taskId) => {
          actions.setCloneOpen(false);
          void load();
          requestNavigate(`/tasks/${taskId}?tab=design`);
        }}
        onCloseCreate={() => actions.setCreateOpen(false)}
        onCreateNameChange={actions.setCreateName}
        onCreateDescriptionChange={actions.setCreateDescription}
        onCreateFolderIdChange={actions.setCreateFolderId}
        onCreateConcurrencyChange={actions.setCreateConcurrency}
        onSubmitCreate={() => void actions.createTask()}
        onReload={() => void load()}
      />
    </div>
  );
}
