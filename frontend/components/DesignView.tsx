"use client";

import { apiFetch } from "@/lib/api";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useEdgesState, useNodesState, type Edge, type EdgeChange } from "@xyflow/react";
import { App, Button } from "@/components/ui/kit";
import { PanelRight } from "lucide-react";
import { useDesignLease } from "@/components/DesignLease";
import { DesignLeaveGuard } from "@/components/DesignLeaveGuard";
import { Forbidden } from "@/components/Forbidden";
import {
  OperatorGuideDrawer,
  type OperatorGuideTab,
} from "@/components/OperatorGuideDrawer";
import { OperatorCatalogProvider } from "@/components/OperatorCatalogProvider";
import {
  envDraftRowsDirty,
  firstEnvRowError,
  type EnvRow,
} from "@/components/operators/EnvVarsEditor";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { useRunInputsModal } from "@/components/RunInputsForm";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { useSession } from "@/components/SessionGate";
import { useConnectionLists } from "@/lib/connectionCatalog";
import { canManageConnections } from "@/lib/editorAccess";
import {
  activeVersionOption,
  canArchiveVersion,
  nextPublishVersion,
  parseNextVersion,
} from "@/lib/activeVersion";
import { parseVariables, type VariableRow } from "@/lib/variables";
import { canReadVariables, isGlobalAdmin, type TaskPermission } from "@/lib/session";
import {
  definitionValidationIssues,
  isOperator,
  type NodeValidationIssue,
} from "@/lib/dagDefinition";
import { type TaskVariable } from "@/lib/runInputs";
import {
  canvasSignature,
  definitionFromFlow,
  flowFromDefinition,
  publishError,
  type OperatorFlowNode,
} from "@/lib/dagFlow";
import { restoredSelection } from "@/lib/editHistory";
import { useOperatorCatalog } from "@/lib/operatorCatalog";
import { DesignBanners } from "@/components/design/DesignBanners";
import { DesignCanvasArea } from "@/components/design/DesignCanvasArea";
import {
  CANVAS_VERSION,
  EMPTY_CANVAS_HINT,
  explain,
  isTypingTarget,
  nodeDisplayName,
  parseDraftDefinition,
  parseVersionRows,
  parseWorkdirRoot,
  pluginRequiredIssues,
  signatureOf,
  type CanvasSnapshot,
  type VersionChoice,
  type VersionRow,
} from "@/components/design/designHelpers";
import { DesignInspectorPanel } from "@/components/design/DesignInspectorPanel";
import { DesignPublishModal } from "@/components/design/DesignPublishModal";
import { DesignTaskSettingsModal } from "@/components/design/DesignTaskSettingsModal";
import { DesignToolbar } from "@/components/design/DesignToolbar";
import { useDesignGraphOps } from "@/components/design/useDesignGraphOps";
import { useDesignHistory } from "@/components/design/useDesignHistory";
import { useDesignRunActions } from "@/components/design/useDesignRunActions";
import { useDesignSettings } from "@/components/design/useDesignSettings";
import { useDesignVersions } from "@/components/design/useDesignVersions";

export function DesignView({
  dagId,
  embedded = false,
  active = true,
  onTaskUpdated,
  onDirtyChange,
}: {
  dagId: string;
  /** Render inside the /tasks workspace pane instead of a full page. */
  embedded?: boolean;
  /** Embedded panes only own the Design lease while the Design tab is active. */
  active?: boolean;
  /** Let the surrounding workspace refresh after task settings change. */
  onTaskUpdated?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { message } = App.useApp();
  const { requestNavigate } = useLeaveGuard();
  const { me, ready } = useSession();
  const [permissions, setPermissions] = useState<TaskPermission[] | null>(null);
  const [accessOpen, setAccessOpen] = useState(false);
  const allowed = permissions === null || permissions.includes("task.edit");
  const canPublish = permissions?.includes("task.publish") ?? false;
  const canTriggerTask = permissions?.includes("task.trigger") ?? false;

  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [nextVersion, setNextVersion] = useState<number | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [versionChoice, setVersionChoice] = useState<VersionChoice>(CANVAS_VERSION);
  const versionChoiceRef = useRef<VersionChoice>(versionChoice);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    versionChoiceRef.current = versionChoice;
  }, [versionChoice]);

  const [nodes, setNodes, onNodesChange] = useNodesState<OperatorFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [variables, setVariables] = useState<TaskVariable[]>([]);
  const [centralizedVariables, setCentralizedVariables] = useState<VariableRow[]>([]);
  const [workdirRoot, setWorkdirRoot] = useState<string | null>(null);
  const [savedSignature, setSavedSignature] = useState(() => canvasSignature([], [], []));
  const [draftSignature, setDraftSignature] = useState(() => canvasSignature([], [], []));
  const { runWithInputs, modal: inputsModal } = useRunInputsModal();
  const canManageConnectionSettings = canManageConnections(me);
  const connections = useConnectionLists(
    Boolean(me?.can_read_connections),
    canManageConnectionSettings,
  );
  const operatorCatalog = useOperatorCatalog(Boolean(me));
  const canLoadVariables = canReadVariables(me);

  useEffect(() => {
    if (!ready || !canLoadVariables) return;
    let alive = true;
    const controller = new AbortController();
    void apiFetch("/variables", { signal: controller.signal })
      .then(async (response) => {
        if (!alive) return;
        if (!response.ok) {
          setCentralizedVariables([]);
          return;
        }
        const body: unknown = await response.json().catch(() => null);
        if (!alive) return;
        const parsed = parseVariables(body);
        setCentralizedVariables(parsed ?? []);
      })
      .catch((cause: unknown) => {
        if (!alive || (cause instanceof Error && cause.name === "AbortError")) return;
        setCentralizedVariables([]);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [canLoadVariables, ready]);

  const catalogEntries =
    operatorCatalog.status === "ready" ? operatorCatalog.entries : null;
  const validationDefinition = useMemo(
    () => definitionFromFlow(nodes, edges, variables),
    [nodes, edges, variables],
  );
  const [envDraftRowsByNode, setEnvDraftRowsByNode] = useState<Record<string, EnvRow[]>>({});
  const updateEnvDraftRows = useCallback((nodeId: string, nextRows: EnvRow[]) => {
    setEnvDraftRowsByNode((current) => {
      if (nextRows.length === 0) {
        if (!(nodeId in current)) return current;
        const next = { ...current };
        delete next[nodeId];
        return next;
      }
      return { ...current, [nodeId]: nextRows };
    });
  }, []);

  const envDraftIssuesByNode = useMemo(() => {
    const map = new Map<string, NodeValidationIssue>();
    const liveIds = new Set(nodes.map((node) => node.id));
    for (const [nodeId, rows] of Object.entries(envDraftRowsByNode)) {
      if (!liveIds.has(nodeId)) continue;
      const problem = firstEnvRowError(rows);
      if (!problem) continue;
      map.set(nodeId, { nodeId, field: "env", tab: "advanced", message: problem });
    }
    return map;
  }, [envDraftRowsByNode, nodes]);

  const issuesByNode = useMemo(() => {
    const grouped = new Map<string, NodeValidationIssue[]>();
    const add = (issue: NodeValidationIssue) => {
      const bucket = grouped.get(issue.nodeId);
      if (bucket) bucket.push(issue);
      else grouped.set(issue.nodeId, [issue]);
    };
    for (const issue of definitionValidationIssues(validationDefinition)) {
      if (issue.field === "env" && envDraftIssuesByNode.has(issue.nodeId)) continue;
      add(issue);
    }
    for (const issue of envDraftIssuesByNode.values()) add(issue);
    for (const node of nodes) {
      const operator = node.data.operator;
      if (operator === "start" || isOperator(operator)) continue;
      const entry = operatorCatalog.byId.get(operator);
      if (!entry) continue;
      for (const issue of pluginRequiredIssues(node, entry)) add(issue);
    }
    return grouped;
  }, [envDraftIssuesByNode, nodes, operatorCatalog.byId, validationDefinition]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const nodesRef = useRef<OperatorFlowNode[]>(nodes);
  useLayoutEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  useLayoutEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fitToken, setFitToken] = useState(0);
  const [quickAddToken, setQuickAddToken] = useState(0);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<OperatorGuideTab>("operator");
  const [guideFocus, setGuideFocus] = useState<{ section: "xcom"; token: number } | null>(null);
  const guideFocusTokenRef = useRef(0);
  const [validationTriggered, setValidationTriggered] = useState(false);
  const [focusField, setFocusField] = useState<{
    nodeId: string;
    field: string;
    token: number;
  } | null>(null);
  const focusTokenRef = useRef(0);
  const draftDefinitionRef = useRef<unknown>(null);
  const refreshOnTenureRef = useRef(false);

  const selectNode = useCallback((nodeId: string | null) => {
    selectedIdRef.current = nodeId;
    setSelectedId(nodeId);
    setFocusField(null);
    setInspectorOpen(nodeId !== null);
  }, []);

  const openAccessDialog = useCallback(() => setAccessOpen(true), []);
  const settings = useDesignSettings({
    dagId,
    message,
    onTaskUpdated,
    onOpenAccess: openAccessDialog,
  });

  const applySnapshot = useCallback(
    (next: CanvasSnapshot) => {
      setNodes(next.nodes);
      setEdges(next.edges);
      setVariables(next.variables);
      setEnvDraftRowsByNode({});
      const nextSelected = restoredSelection(next.selectedId, next.nodes);
      setSelectedId(nextSelected);
      setFocusField(null);
      if (nextSelected !== null) setInspectorOpen(true);
    },
    [setEdges, setNodes],
  );

  const history = useDesignHistory({
    nodes,
    edges,
    variables,
    selectedId,
    onApplySnapshot: applySnapshot,
  });
  const { resetHistory } = history;
  const { applyFolders, applyLoadedTaskSettings } = settings;

  const applyDefinition = useCallback(
    (definition: unknown) => {
      const flow = flowFromDefinition(definition);
      setSavedSignature(canvasSignature(flow.nodes, flow.edges, flow.variables));
      setNodes(flow.nodes);
      setEdges(flow.edges);
      setVariables(flow.variables);
      setSelectedId(null);
      setEnvDraftRowsByNode({});
      setValidationTriggered(false);
      setFocusField(null);
      setFitToken((value) => value + 1);
    },
    [setEdges, setNodes],
  );

  const load = useCallback(async (): Promise<boolean> => {
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, versionResponse, draftResponse, folderResponse] = await Promise.all([
        apiFetch(`/dags/${dagId}`),
        apiFetch(`/dags/${dagId}/versions`),
        apiFetch(`/dags/${dagId}/draft`),
        apiFetch("/folders"),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const versionBody: unknown = await versionResponse.json().catch(() => null);
      const draftBody: unknown = await draftResponse.json().catch(() => null);
      const folderBody: unknown = await folderResponse.json().catch(() => null);
      if (!taskResponse.ok) {
        if (taskResponse.status === 403) setPermissions([]);
        setError(explain(taskBody, taskResponse.status));
        return false;
      }
      if (!versionResponse.ok) {
        setError(explain(versionBody, versionResponse.status));
        return false;
      }
      if (!draftResponse.ok) {
        setError(explain(draftBody, draftResponse.status));
        return false;
      }
      setNextVersion(parseNextVersion(taskBody));
      if (taskBody && typeof taskBody === "object") {
        const task = taskBody as {
          name?: unknown;
          description?: unknown;
          concurrency?: unknown;
          folder_id?: unknown;
          permissions?: unknown;
        };
        setPermissions(
          Array.isArray(task.permissions)
            ? (task.permissions.filter((item): item is string => typeof item === "string") as TaskPermission[])
            : [],
        );
        applyLoadedTaskSettings({
          name: typeof task.name === "string" ? task.name : "",
          description: typeof task.description === "string" ? task.description : "",
          concurrency: typeof task.concurrency === "number" ? task.concurrency : 1,
          folderId: typeof task.folder_id === "number" ? task.folder_id : null,
        });
      }
      applyFolders(folderBody);
      const rows = parseVersionRows(versionBody);
      if (!rows) {
        setError(explain(versionBody, versionResponse.status));
        return false;
      }
      const activeRow = activeVersionOption(rows);
      const draft = parseDraftDefinition(draftBody);
      setWorkdirRoot(parseWorkdirRoot(draftBody));
      setVersions(rows);
      setVersion(activeRow ? activeRow.version : null);
      const base = draft ?? activeRow?.definition ?? null;
      draftDefinitionRef.current = base;
      setDraftSignature(base ? signatureOf(base) : canvasSignature([], [], []));
      setVersionChoice(CANVAS_VERSION);
      applyDefinition(base);
      resetHistory();
      setHasLoaded(true);
      return true;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setLoading(false);
    }
  }, [applyDefinition, applyFolders, applyLoadedTaskSettings, dagId, resetHistory]);

  useEffect(() => {
    if (!allowed) return;
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [allowed, load]);

  useEffect(() => {
    setNodes((current) => {
      let changed = false;
      const next = current.map((node) => {
        const selected = node.id === selectedId;
        if (Boolean(node.selected) === selected) return node;
        changed = true;
        return { ...node, selected };
      });
      return changed ? next : current;
    });
  }, [selectedId, setNodes]);

  const dirty =
    canvasSignature(nodes, edges, variables) !== savedSignature ||
    nodes.some((node) => {
      const rows = envDraftRowsByNode[node.id];
      return rows !== undefined && envDraftRowsDirty(rows, node.data.config.env);
    });
  const workCount = nodes.filter((node) => node.data.operator !== "start").length;
  const archivedView =
    versionChoice !== CANVAS_VERSION &&
    versions.some((row) => row.id === versionChoice && row.archived === true);

  const lease = useDesignLease({
    dagId,
    inScope: allowed && hasLoaded && active,
    archived: archivedView,
    // The initial load already ran before the lease can be claimed. Reloading
    // here would race a version selection and snap the canvas back to Draft.
    // Returning to the Design tab after releasing the lease is a new tenure,
    // so it must reload whatever draft is current on the server.
    onTenureStart: async () => {
      if (!hasLoaded || refreshOnTenureRef.current) {
        refreshOnTenureRef.current = false;
        await load();
      }
      return true;
    },
  });

  useEffect(() => {
    if (!active) refreshOnTenureRef.current = true;
  }, [active]);

  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);
  useEffect(() => {
    return () => onDirtyChangeRef.current?.(false);
  }, []);

  const readOnly = versionChoice !== CANVAS_VERSION || !lease.editable;
  const viewingRow =
    versionChoice === CANVAS_VERSION
      ? null
      : versions.find((row) => row.id === versionChoice) ?? null;

  /** Draft is the only editable surface; a version is always a read-only view. */
  const editingBlocked = () => versionChoice !== CANVAS_VERSION || !lease.editable;

  function locateFirstIssue(
    issues: readonly NodeValidationIssue[],
    fallbackProblem?: string | null,
  ): boolean {
    setValidationTriggered(true);
    const first = issues[0];
    if (!first) {
      if (fallbackProblem) message.error(fallbackProblem);
      return true;
    }
    const target = nodes.find((node) => node.id === first.nodeId);
    const label = target ? nodeDisplayName(target) : first.nodeId;
    message.error(`${label}: ${first.message}`);
    setSelectedId(first.nodeId);
    setInspectorOpen(true);
    focusTokenRef.current += 1;
    setFocusField({ nodeId: first.nodeId, field: first.field, token: focusTokenRef.current });
    return true;
  }

  function orderedEnvDraftIssues(): NodeValidationIssue[] {
    const ordered: NodeValidationIssue[] = [];
    for (const node of nodes) {
      const issue = envDraftIssuesByNode.get(node.id);
      if (issue) ordered.push(issue);
    }
    return ordered;
  }

  function blockOnCanvasValidation(): boolean {
    const problem = publishError(nodes, edges, variables);
    const issues: NodeValidationIssue[] = [];
    for (const node of nodes) {
      const nodeIssues = issuesByNode.get(node.id);
      if (nodeIssues) issues.push(...nodeIssues);
    }
    if (!problem && issues.length === 0) return false;
    return locateFirstIssue(issues, problem);
  }

  function blockOnNodeValidation(node: OperatorFlowNode): boolean {
    const issues = issuesByNode.get(node.id) ?? [];
    if (issues.length === 0) return false;
    return locateFirstIssue(issues);
  }

  const protectedIds = new Set(
    nodes.filter((node) => node.data.operator === "start").map((node) => node.id),
  );

  const runActions = useDesignRunActions({
    dagId,
    nodes,
    edges,
    variables,
    versions,
    versionChoice,
    dirty,
    selectedId,
    runWithInputs,
    message,
    blockOnCanvasValidation,
    blockOnNodeValidation,
  });

  const graphOps = useDesignGraphOps({
    nodes,
    edges,
    selectedId,
    protectedIds,
    nodesRef,
    selectedIdRef,
    catalogById: operatorCatalog.byId,
    editingBlocked,
    pushHistory: history.pushHistory,
    beginEditBatch: history.beginEditBatch,
    setNodes,
    setEdges,
    setVariables,
    setEnvDraftRowsByNode,
    setSelectedId,
    setFocusField,
    setFitToken,
    selectNode,
    onNodesChange,
    message,
  });

  const versionOps = useDesignVersions({
    dagId,
    nodes,
    edges,
    variables,
    archivedView,
    draftSignature,
    draftDefinitionRef,
    versionChoiceRef,
    lease,
    editingBlocked,
    applyDefinition,
    setVersions,
    setVersion,
    setNextVersion,
    setVersionChoice,
    setSavedSignature,
    setDraftSignature,
    setSelectedId,
    closeEditBatch: history.closeEditBatch,
    resetHistory: history.resetHistory,
    orderedEnvDraftIssues,
    locateFirstIssue,
    blockOnCanvasValidation,
    load,
    message,
    onTaskUpdated,
  });

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey) {
        const key = event.key.toLowerCase();
        if (key === "s") {
          event.preventDefault();
          if (!readOnly) void versionOps.saveDraft();
          return;
        }
        if (key === "z" && !readOnly) {
          event.preventDefault();
          if (event.shiftKey) history.redo(editingBlocked());
          else history.undo(editingBlocked());
        }
        if (!readOnly && !isTypingTarget(event.target) && key === "c") {
          event.preventDefault();
          graphOps.copySelected();
        }
        if (!readOnly && !isTypingTarget(event.target) && key === "v") {
          event.preventDefault();
          graphOps.pasteNode();
        }
        return;
      }
      if (event.altKey || isTypingTarget(event.target)) return;
      if (event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFitToken((value) => value + 1);
        return;
      }
      if (!readOnly && event.key.toLowerCase() === "n") {
        event.preventDefault();
        setQuickAddToken((value) => value + 1);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (ready && !allowed) return <Forbidden />;

  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const selectedEntry = selected ? operatorCatalog.byId.get(selected.data.operator) ?? null : null;
  const activeLive = activeVersionOption(versions);
  const chosenVersion =
    dirty || versionChoice === CANVAS_VERSION
      ? null
      : versions.find((row) => row.id === versionChoice && row.archived !== true) ?? null;
  const archiveTarget = canArchiveVersion(chosenVersion) ? chosenVersion : null;
  const nextPublishNumber = nextPublishVersion(nextVersion, versions);
  const firstPublish = activeLive === null;
  const { publishNotice } = versionOps;
  const publishedNoticeRow =
    publishNotice && publishNotice !== null
      ? versions.find((row) => row.id === publishNotice.id) ??
        (activeLive?.version === publishNotice.version ? activeLive : null)
      : null;
  const noticeIsActive =
    publishNotice && publishNotice !== null
      ? publishNotice.isActive || publishedNoticeRow?.is_active === true
      : true;
  const watchedRunId = runActions.watched?.dagId === dagId ? runActions.watched.runId : null;
  const tryHint = dirty
    ? "Unsaved edits. Tests this node with the configuration on the canvas. The result is stored on a debug run."
    : "Tests this node with the configuration on the canvas. The result is stored on a debug run.";

  return (
    <OperatorCatalogProvider entries={catalogEntries}>
      <div
        ref={rootRef}
        data-embedded={embedded ? "true" : undefined}
        data-lease-phase={lease.phase.kind}
        style={{
          display: "flex",
          flexDirection: "column",
          // The console layout gives /tasks a full-bleed flex main. Standalone
          // design must claim that row instead of sizing itself to its content.
          flex: embedded ? undefined : "1 1 0%",
          width: embedded ? undefined : "100%",
          height: "100%",
          minWidth: 0,
          minHeight: embedded ? 0 : 560,
        }}
      >
        {inputsModal}
        {accessOpen ? (
          <TaskAccessDialog
            dagId={Number(dagId)}
            open
            onOpenChange={(open) => {
              if (!open) setAccessOpen(false);
            }}
            onSaved={() => void load()}
          />
        ) : null}
        <DesignLeaveGuard
          dagId={dagId}
          dirty={dirty && active}
          publishing={versionOps.publishing}
          onPublish={() => versionOps.publish()}
          canPublish={canPublish && !archivedView}
          onSaveDraft={!readOnly ? versionOps.saveDraft : undefined}
          savingDraft={versionOps.savingDraft}
        />
        <DesignToolbar
          embedded={embedded}
          taskName={settings.taskName}
          loading={loading}
          version={version}
          hasError={error !== null}
          dirty={dirty}
          versionChoice={versionChoice}
          versions={versions}
          readOnly={readOnly}
          savingDraft={versionOps.savingDraft}
          archiveTarget={archiveTarget}
          canPublish={canPublish}
          canTriggerTask={canTriggerTask}
          archivingId={versionOps.archivingId}
          debugging={runActions.debugging}
          drying={runActions.drying}
          triggering={runActions.triggering}
          archivedView={archivedView}
          publishing={versionOps.publishing}
          activeLive={activeLive}
          onSelectDraft={versionOps.backToDraft}
          onSelectVersion={(row) => {
            setVersionChoice(row.id);
            applyDefinition(row.definition);
            setSavedSignature(signatureOf(row.definition));
            setSelectedId(null);
          }}
          onSaveDraft={() => void versionOps.saveDraft()}
          onArchiveVersion={versionOps.archiveVersion}
          onOpenSettings={settings.openSettings}
          onDebugRun={() => void runActions.debugRun()}
          onDryRun={() => void runActions.dryRun()}
          onRunPublished={(row) => void runActions.runPublished(row)}
          onOpenPublishModal={versionOps.openPublishModal}
        />
        <DesignBanners
          lease={lease}
          viewingRow={viewingRow}
          canPublish={canPublish}
          activatingId={versionOps.activatingId}
          onBackToDraft={versionOps.backToDraft}
          onActivateVersion={(row) => void versionOps.activateVersion(row)}
          onRestoreVersionToDraft={versionOps.restoreVersionToDraft}
          publishNotice={publishNotice}
          dirty={dirty}
          noticeIsActive={noticeIsActive}
          publishedNoticeRow={publishedNoticeRow}
          canTriggerTask={canTriggerTask}
          triggering={runActions.triggering}
          onDismissPublishNotice={() => versionOps.setPublishNotice(false)}
          onRunPublished={(row) => void runActions.runPublished(row)}
          onOpenTask={() => requestNavigate(`/tasks/${dagId}?tab=run`)}
          error={error}
          onRetryLoad={() => void load()}
        />
        <div className="design-inspector-bar">
          <Button
            aria-controls="design-inspector"
            aria-expanded={inspectorOpen}
            icon={<PanelRight />}
            onClick={() => setInspectorOpen((open) => !open)}
          >
            Inspector
          </Button>
        </div>
        <div
          className="design-workspace"
          style={{ display: "flex", gap: 16, alignItems: "stretch", flex: 1, minHeight: 0 }}
        >
          <DesignCanvasArea
            dagId={dagId}
            watchedRunId={watchedRunId}
            onSelectRun={(runId) => runActions.setWatched({ dagId, runId })}
            onCloseWatch={() => runActions.setWatched(null)}
            issuesByNode={issuesByNode}
            validationTriggered={validationTriggered}
            connections={connections}
            readOnly={readOnly}
            workCount={workCount}
            operatorEntries={operatorCatalog.entries}
            onAddOperator={graphOps.addOperator}
            canvasRef={canvasRef}
            loading={loading}
            nodes={nodes}
            edges={edges}
            onNodesChange={graphOps.handleNodesChange}
            onEdgesChange={(changes: EdgeChange[]) => {
              if (changes.some((change) => change.type === "remove")) history.pushHistory();
              onEdgesChange(changes);
            }}
            onConnect={graphOps.onConnect}
            onQuickAdd={graphOps.quickAddOperator}
            onAddAt={graphOps.addOperatorAt}
            onDropOperator={graphOps.addOperatorAt}
            quickAddToken={quickAddToken}
            onAutoLayout={graphOps.layoutCanvas}
            onUndo={() => history.undo(editingBlocked())}
            onRedo={() => history.redo(editingBlocked())}
            onRegisterInsertPoint={graphOps.registerInsertPoint}
            canUndo={history.past.length > 0}
            canRedo={history.future.length > 0}
            onSelect={selectNode}
            fitToken={fitToken}
            hint={!loading && workCount === 0 ? EMPTY_CANVAS_HINT : null}
          />
          <DesignInspectorPanel
            inspectorOpen={inspectorOpen}
            onClose={() => setInspectorOpen(false)}
            viewingRow={viewingRow}
            selected={selected}
            selectedEntry={selectedEntry}
            nodes={nodes}
            edges={edges}
            variables={variables}
            centralizedVariables={centralizedVariables}
            canLoadVariables={canLoadVariables}
            connections={connections}
            operatorCatalogStatus={operatorCatalog.status}
            workdirRoot={workdirRoot}
            onChange={graphOps.updateSelected}
            onDisplayName={graphOps.updateDisplayName}
            onTriggerRule={graphOps.updateTriggerRule}
            onDescription={graphOps.updateDescription}
            onDelete={graphOps.deleteSelected}
            onInputsChange={graphOps.updateInputs}
            onVariablesChange={graphOps.updateVariables}
            onOpenGuide={(tab, section) => {
              if (section === "xcom") {
                guideFocusTokenRef.current += 1;
                setGuideTab("operator");
                setGuideFocus({ section: "xcom", token: guideFocusTokenRef.current });
              } else {
                setGuideTab(tab === "advanced" ? "advanced" : "operator");
                setGuideFocus(null);
              }
              setGuideOpen(true);
            }}
            onTryRun={
              !selected || versionChoice !== CANVAS_VERSION || selected.data.operator === "start"
                ? undefined
                : () => void runActions.tryRunNode()
            }
            trying={runActions.trying}
            tryHint={tryHint}
            readOnly={readOnly}
            validationIssues={selected ? issuesByNode.get(selected.id) ?? [] : []}
            validationTriggered={validationTriggered}
            focusField={focusField}
            envDraftRows={selected ? envDraftRowsByNode[selected.id] : undefined}
            onEnvDraftRowsChange={updateEnvDraftRows}
          />
          <OperatorGuideDrawer
            open={guideOpen}
            tab={guideTab}
            onTabChange={(next) => {
              setGuideTab(next);
              setGuideFocus(null);
            }}
            onClose={() => {
              setGuideOpen(false);
              setGuideFocus(null);
            }}
            focusSection={guideFocus?.section ?? null}
            focusToken={guideFocus?.token ?? null}
            operator={selected?.data.operator ?? null}
            pluginEntry={selected ? selectedEntry : null}
            catalogStatus={operatorCatalog.status}
            resolveReturnFocus={() =>
              rootRef.current?.querySelector<HTMLElement>(
                '[data-testid="inspector-guide-button"]',
              ) ??
              canvasRef.current ??
              null
            }
          />
        </div>
        <DesignTaskSettingsModal
          dagId={dagId}
          embedded={embedded}
          open={settings.settingsOpen}
          tab={settings.settingsTab}
          onTabChange={settings.requestSettingsTab}
          onClose={settings.requestCloseSettings}
          onSave={() => void settings.saveTaskSettings()}
          savingSettings={settings.savingSettings}
          loading={loading}
          permissions={permissions}
          onManageAccess={settings.requestManageAccess}
          taskName={settings.taskName}
          onTaskNameChange={settings.setTaskName}
          taskDescription={settings.taskDescription}
          onTaskDescriptionChange={settings.setTaskDescription}
          folderId={settings.folderId}
          onFolderIdChange={settings.setFolderId}
          folders={settings.folders}
          isAdmin={isGlobalAdmin(me)}
          concurrency={settings.concurrency}
          onConcurrencyChange={settings.setConcurrency}
          generalSettingsDirty={settings.generalSettingsDirty}
          scheduleDirty={settings.scheduleDirty}
          onScheduleDirtyChange={settings.setScheduleDirty}
          alertsDirty={settings.alertsDirty}
          onAlertsDirtyChange={settings.setAlertsDirty}
          activeLive={activeLive}
          allowed={allowed}
          onTaskUpdated={onTaskUpdated}
          pendingSettingsAction={settings.pendingSettingsAction}
          onCancelDiscard={() => settings.setPendingSettingsAction(null)}
          onConfirmDiscard={settings.confirmDiscardSettings}
        />
        <DesignPublishModal
          open={versionOps.publishModalOpen}
          nextPublishNumber={nextPublishNumber}
          activeLive={activeLive}
          firstPublish={firstPublish}
          publishSetActive={versionOps.publishSetActive}
          publishing={versionOps.publishing}
          onSetActiveChange={versionOps.setPublishSetActive}
          onCancel={() => {
            if (!versionOps.publishing) versionOps.setPublishModalOpen(false);
          }}
          onConfirm={() => {
            void versionOps.publish(firstPublish ? true : versionOps.publishSetActive);
          }}
        />
      </div>
    </OperatorCatalogProvider>
  );
}
