"use client";

import { apiFetch } from "@/lib/api";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addEdge, applyNodeChanges, useEdgesState, useNodesState, type Connection, type Edge, type EdgeChange } from "@xyflow/react";
import { Alert, App, Button, Checkbox, Drawer, Dropdown, Input, InputNumber, Modal, Popconfirm, Select, Space, Tabs, Tag, Typography } from "@/components/ui/kit";
import type { MenuProps } from "@/components/ui/kit";
import { ChevronDown, KeyRound, PanelRight, PlayCircle, Settings, X } from "lucide-react";
import { CanvasRunProvider, useCanvasRun } from "@/components/CanvasRunWatch";
import { DesignCanvas, type CanvasHint } from "@/components/DesignCanvas";
import { DesignLeaseBanner, useDesignLease } from "@/components/DesignLease";
import { DesignLeaveGuard } from "@/components/DesignLeaveGuard";
import { Forbidden } from "@/components/Forbidden";
import { OperatorConfigForm } from "@/components/OperatorConfigForm";
import {
  OperatorGuideDrawer,
  type OperatorGuideTab,
} from "@/components/OperatorGuideDrawer";
import { OperatorCatalogProvider } from "@/components/OperatorCatalogProvider";
import { CanvasValidationProvider } from "@/components/operators/NodeValidationContext";
import {
  envDraftRowsDirty,
  firstEnvRowError,
  type EnvRow,
} from "@/components/operators/EnvVarsEditor";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { OperatorPalette } from "@/components/OperatorPalette";
import { useRunInputsModal } from "@/components/RunInputsForm";
import { FollowUp } from "@/components/FollowUp";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import { useConnectionLists } from "@/lib/connectionCatalog";
import {
  canManageConnections,
  designFolderHint,
  designFolderOptions,
} from "@/lib/editorAccess";
import { designLockRejection } from "@/lib/designLease";
import {
  activeVersionOption,
  canArchiveVersion,
  defaultRunVersion,
  nextPublishVersion,
  parseNextVersion,
  parseVersionOption,
  versionOptionLabel,
  type VersionOption,
} from "@/lib/activeVersion";
import {
  buildPlaceholderCatalog,
  mergeScopedVariables,
} from "@/lib/placeholderCatalog";
import { parseVariables, type VariableRow } from "@/lib/variables";
import { canReadVariables, isGlobalAdmin, type TaskPermission } from "@/lib/session";
import {
  definitionValidationIssues,
  envDefinitionError,
  isOperator,
  operatorLabel,
  parseDefinition,
  serializeDefinition,
  retryDefinitionError,
  timeoutDefinitionError,
  type NodeValidationIssue,
  type OperatorConfig,
} from "@/lib/dagDefinition";
import { startFields, type InputField, type TaskVariable } from "@/lib/runInputs";
import {
  canvasSignature,
  definitionFromFlow,
  edgeId,
  flowFromDefinition,
  freshNode,
  isLabeledBranchNode,
  nextNodeId,
  nextSelectedIdFromChanges,
  pastedNodeData,
  publishError,
  type OperatorFlowNode,
} from "@/lib/dagFlow";
import {
  EDIT_BATCH_MS,
  pushFutureSnapshot,
  pushPastSnapshot,
  restoredSelection,
} from "@/lib/editHistory";
import { autoLayout } from "@/lib/autoLayout";
import {
  configValue,
  useOperatorCatalog,
  type OperatorCatalogEntry,
} from "@/lib/operatorCatalog";
import { FailureAlertsSettings } from "@/components/FailureAlertsSettings";
import { ScheduleSettings } from "@/components/ScheduleSettings";


const CANVAS_VERSION = "canvas";

const EMPTY_CANVAS_HINT: CanvasHint = {
  title: "Start here",
  steps: [
    "Click an operator in the left palette to add it",
    "Drag from Start to connect, then select a node to configure",
    "Publish, then open the task to run it or change settings",
  ],
};

type VersionChoice = number | typeof CANVAS_VERSION;

type PublishNotice = { version: number; id: number | null; isActive: boolean };

type CanvasSnapshot = {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
  selectedId: string | null;
};

type VersionRow = VersionOption & {
  definition: unknown;
};

type SettingsTab = "general" | "schedule" | "alerts";

type SettingsBaseline = {
  name: string;
  description: string;
  concurrency: number;
  folderId: number | null;
};

type PendingSettingsAction =
  | { kind: "close"; from: SettingsTab }
  | { kind: "access"; from: SettingsTab }
  | { kind: "switch"; from: SettingsTab; tab: SettingsTab };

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
  const [taskName, setTaskName] = useState("");
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [nextVersion, setNextVersion] = useState<number | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [versionChoice, setVersionChoice] = useState<VersionChoice>(CANVAS_VERSION);
  const versionChoiceRef = useRef<VersionChoice>(versionChoice);
  const sidebarRef = useRef<HTMLElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    versionChoiceRef.current = versionChoice;
  }, [versionChoice]);
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    // Capture on window runs before the canvas wheel listener. A wheel whose
    // pointer is over the sidebar must not reach that zoom, including when the
    // hit target is an editable field. The expanded editor layer is portaled
    // above the sidebar and keeps its own wheel.
    const onWheel = (event: WheelEvent) => {
      if (!pointerIsOver(sidebar, event)) return;
      const target = event.target instanceof Node ? event.target : null;
      const element = target instanceof Element ? target : target instanceof Text ? target.parentElement : null;
      if (
        element &&
        !sidebar.contains(element) &&
        (element.closest("[data-source-editor-layer]") ||
          element.closest("[data-operator-guide-drawer]"))
      ) {
        return;
      }
      const field = scrollableField(event.target, sidebar, event);
      event.stopPropagation();
      if (field) return;
      event.preventDefault();
      sidebar.scrollTop += event.deltaY;
      sidebar.scrollLeft += event.deltaX;
    };
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => window.removeEventListener("wheel", onWheel, { capture: true });
  }, []);
  const [nodes, setNodes, onNodesChange] = useNodesState<OperatorFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [variables, setVariables] = useState<TaskVariable[]>([]);
  const [centralizedVariables, setCentralizedVariables] = useState<VariableRow[]>([]);
  const [variablesStatus, setVariablesStatus] = useState<"loading" | "ready" | "error">("loading");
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
          setVariablesStatus("error");
          return;
        }
        const body: unknown = await response.json().catch(() => null);
        if (!alive) return;
        const parsed = parseVariables(body);
        if (!parsed) {
          setCentralizedVariables([]);
          setVariablesStatus("error");
          return;
        }
        setCentralizedVariables(parsed);
        setVariablesStatus("ready");
      })
      .catch((cause: unknown) => {
        if (!alive || (cause instanceof Error && cause.name === "AbortError")) return;
        setCentralizedVariables([]);
        setVariablesStatus("error");
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [canLoadVariables, ready]);
  const resolvedVariablesStatus: "loading" | "ready" | "error" =
    ready && !canLoadVariables ? "ready" : variablesStatus;
  const scopedVariables = useMemo(
    () => mergeScopedVariables(variables, canLoadVariables ? centralizedVariables : []),
    [variables, centralizedVariables, canLoadVariables],
  );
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
      map.set(nodeId, {
        nodeId,
        field: "env",
        tab: "advanced",
        message: problem,
      });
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
  const [publishing, setPublishing] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [publishSetActive, setPublishSetActive] = useState(true);
  const [activatingId, setActivatingId] = useState<number | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [drying, setDrying] = useState(false);
  const [trying, setTrying] = useState(false);
  const [archivingId, setArchivingId] = useState<number | null>(null);
  const [fitToken, setFitToken] = useState(0);
  const [quickAddToken, setQuickAddToken] = useState(0);
  const [publishNotice, setPublishNotice] = useState<PublishNotice | null | false>(false);
  const [watched, setWatched] = useState<{ dagId: string; runId: number } | null>(null);
  const [past, setPast] = useState<CanvasSnapshot[]>([]);
  const [future, setFuture] = useState<CanvasSnapshot[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [settingsBaseline, setSettingsBaseline] = useState<SettingsBaseline>({
    name: "",
    description: "",
    concurrency: 1,
    folderId: null,
  });
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [alertsDirty, setAlertsDirty] = useState(false);
  const [pendingSettingsAction, setPendingSettingsAction] = useState<PendingSettingsAction | null>(
    null,
  );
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
  const selectNode = useCallback((nodeId: string | null) => {
    selectedIdRef.current = nodeId;
    setSelectedId(nodeId);
    setFocusField(null);
    setInspectorOpen(nodeId !== null);
  }, []);
  const focusTokenRef = useRef(0);
  const clipboardRef = useRef<OperatorFlowNode | null>(null);
  const [taskDescription, setTaskDescription] = useState("");
  const [concurrency, setConcurrency] = useState(1);
  const [folderId, setFolderId] = useState<number | null>(null);
  const [folders, setFolders] = useState<
    { id: number; name: string; can_create_task?: boolean }[]
  >([]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const draftDefinitionRef = useRef<unknown>(null);
  const editBatchOpenRef = useRef(false);
  const editBatchTimerRef = useRef<number | null>(null);
  const refreshOnTenureRef = useRef(false);
  const generalSettingsDirty =
    taskName !== settingsBaseline.name ||
    taskDescription !== settingsBaseline.description ||
    concurrency !== settingsBaseline.concurrency ||
    folderId !== settingsBaseline.folderId;
  const insertPointRef = useRef<(() => { x: number; y: number }) | null>(null);
  const registerInsertPoint = useCallback((getPoint: () => { x: number; y: number }) => {
    insertPointRef.current = getPoint;
  }, []);
  const watchedRunId = watched?.dagId === dagId ? watched.runId : null;

  // Deep links (#schedule, #failure-alerts) open the matching Task settings
  // tab. Hydration keeps the server's false state, so read the hash once the
  // page is interactive and follow later hash changes from the task menu.
  useEffect(() => {
    const openFromHash = () => {
      if (window.location.hash === "#schedule") {
        setSettingsTab("schedule");
        setSettingsOpen(true);
      } else if (window.location.hash === "#failure-alerts") {
        setSettingsTab("alerts");
        setSettingsOpen(true);
      }
    };
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    return () => window.removeEventListener("hashchange", openFromHash);
  }, []);

  const applyDefinition = useCallback((definition: unknown) => {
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
  }, [setEdges, setFocusField, setNodes, setValidationTriggered]);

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
        const loadedName = typeof task.name === "string" ? task.name : "";
        const loadedDescription = typeof task.description === "string" ? task.description : "";
        const loadedConcurrency = typeof task.concurrency === "number" ? task.concurrency : 1;
        const loadedFolderId = typeof task.folder_id === "number" ? task.folder_id : null;
        setTaskName(loadedName);
        setTaskDescription(loadedDescription);
        setConcurrency(loadedConcurrency);
        setFolderId(loadedFolderId);
        setSettingsBaseline({
          name: loadedName,
          description: loadedDescription,
          concurrency: loadedConcurrency,
          folderId: loadedFolderId,
        });
      }
      if (Array.isArray(folderBody)) {
        setFolders(
          folderBody
            .filter(
              (row): row is { id: number; name: string; can_create_task?: boolean } =>
                Boolean(row) &&
                typeof (row as { id?: unknown }).id === "number" &&
                typeof (row as { name?: unknown }).name === "string",
            )
            .map((row) => ({
              id: row.id,
              name: row.name,
              can_create_task:
                (row as { can_create_task?: unknown }).can_create_task === true,
            })),
        );
      }
      const rows = parseVersionRows(versionBody);
      if (!rows) {
        setError(explain(versionBody, versionResponse.status));
        return false;
      }
      const active = activeVersionOption(rows);
      const draft = parseDraftDefinition(draftBody);
      setWorkdirRoot(parseWorkdirRoot(draftBody));
      setVersions(rows);
      setVersion(active ? active.version : null);
      const base = draft ?? active?.definition ?? null;
      draftDefinitionRef.current = base;
      setDraftSignature(base ? signatureOf(base) : canvasSignature([], [], []));
      setVersionChoice(CANVAS_VERSION);
      applyDefinition(base);
      if (editBatchTimerRef.current !== null) {
        window.clearTimeout(editBatchTimerRef.current);
        editBatchTimerRef.current = null;
      }
      editBatchOpenRef.current = false;
      setPast([]);
      setFuture([]);
      setHasLoaded(true);
      return true;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setLoading(false);
    }
  }, [applyDefinition, dagId, setConcurrency]);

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

  useEffect(() => {
    if (editBatchTimerRef.current !== null) {
      window.clearTimeout(editBatchTimerRef.current);
      editBatchTimerRef.current = null;
    }
    editBatchOpenRef.current = false;
  }, [selectedId]);

  useEffect(() => {
    return () => {
      if (editBatchTimerRef.current !== null) window.clearTimeout(editBatchTimerRef.current);
    };
  }, []);

  function viewingVersionRow(): VersionRow | null {
    if (versionChoice === CANVAS_VERSION) return null;
    return versions.find((row) => row.id === versionChoice) ?? null;
  }

  /** Draft is the only editable surface; a version is always a read-only view. */
  function editingBlocked(): boolean {
    return versionChoice !== CANVAS_VERSION || !lease.editable;
  }

  function snapshot(): CanvasSnapshot {
    return { nodes, edges, variables, selectedId };
  }

  function closeEditBatch() {
    if (editBatchTimerRef.current !== null) {
      window.clearTimeout(editBatchTimerRef.current);
      editBatchTimerRef.current = null;
    }
    editBatchOpenRef.current = false;
  }

  function pushHistory() {
    closeEditBatch();
    setPast((current) => pushPastSnapshot(current, snapshot()));
    setFuture([]);
  }

  /** Record the first change of a 400ms typing burst; later keystrokes share it. */
  function beginEditBatch() {
    if (!editBatchOpenRef.current) {
      pushHistory();
      editBatchOpenRef.current = true;
    }
    if (editBatchTimerRef.current !== null) {
      window.clearTimeout(editBatchTimerRef.current);
    }
    editBatchTimerRef.current = window.setTimeout(() => {
      editBatchOpenRef.current = false;
      editBatchTimerRef.current = null;
    }, EDIT_BATCH_MS);
  }

  function applySnapshot(next: CanvasSnapshot) {
    setNodes(next.nodes);
    setEdges(next.edges);
    setVariables(next.variables);
    setEnvDraftRowsByNode({});
    const nextSelected = restoredSelection(next.selectedId, next.nodes);
    setSelectedId(nextSelected);
    setFocusField(null);
    if (nextSelected !== null) setInspectorOpen(true);
  }

  function undo() {
    if (editingBlocked() || past.length === 0) return;
    closeEditBatch();
    const previous = past[past.length - 1];
    setPast(past.slice(0, -1));
    setFuture(pushFutureSnapshot(future, snapshot()));
    applySnapshot(previous);
  }

  function redo() {
    if (editingBlocked() || future.length === 0) return;
    closeEditBatch();
    const next = future[0];
    setFuture(future.slice(1));
    setPast(pushPastSnapshot(past, snapshot()));
    applySnapshot(next);
  }

  function catalogEntry(operator: string) {
    return operatorCatalog.byId.get(operator) ?? null;
  }

  function addOperator(operator: string) {
    if (editingBlocked()) return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    node.id = id;
    const center = insertPointRef.current?.();
    if (center) {
      // Drop new nodes into the visible canvas instead of an off-screen grid.
      // Pick the first nearby slot that does not overlap an existing node.
      const candidates = [
        [0, 0],
        [0, 150],
        [240, 0],
        [0, -150],
        [-240, 0],
        [240, 150],
        [-240, 150],
        [240, -150],
        [-240, -150],
      ];
      const spot =
        candidates
          .map(([dx, dy]) => ({ x: center.x - 90 + dx, y: center.y - 20 + dy }))
          .find(
            (point) =>
              !nodes.some(
                (item) =>
                  Math.abs(item.position.x - point.x) < 200 &&
                  Math.abs(item.position.y - point.y) < 110,
              ),
          ) ?? { x: center.x - 90, y: center.y - 20 };
      node.position = spot;
    }
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setFocusField(null);
  }

  function addOperatorAt(operator: string, position: { x: number; y: number }) {
    if (editingBlocked()) return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    node.id = id;
    node.position = { x: position.x - 90, y: position.y - 24 };
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setFocusField(null);
  }

  function quickAddOperator(
    operator: string,
    position: { x: number; y: number },
    sourceId: string,
    sourceHandle: string | null,
  ) {
    if (editingBlocked()) return;
    const source = nodes.find((node) => node.id === sourceId);
    if (!source) return;
    const labeled = isLabeledBranchNode(source);
    const handle =
      labeled && (sourceHandle === "true" || sourceHandle === "false") ? sourceHandle : null;
    if (labeled && handle === null) return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    node.id = id;
    node.position = position;
    setNodes((current) => [...current, node]);
    setEdges((current) =>
      addEdge(
        {
          id: edgeId(sourceId, id),
          source: sourceId,
          target: id,
          ...(handle ? { label: handle, sourceHandle: handle } : {}),
        },
        current,
      ),
    );
    setSelectedId(id);
    setFocusField(null);
  }

  function layoutCanvas() {
    if (editingBlocked()) return;
    const positions = autoLayout(nodes, edges);
    if (positions.size === 0) return;
    pushHistory();
    setNodes((current) =>
      current.map((node) => {
        const position = positions.get(node.id);
        return position ? { ...node, position } : node;
      }),
    );
    setFitToken((value) => value + 1);
  }

  function backToDraft() {
    const base = draftDefinitionRef.current;
    closeEditBatch();
    setVersionChoice(CANVAS_VERSION);
    applyDefinition(base);
    setSavedSignature(draftSignature);
    setPast([]);
    setFuture([]);
  }

  function restoreVersionToDraft(row: VersionRow) {
    if (!lease.editable) return;
    closeEditBatch();
    setVersionChoice(CANVAS_VERSION);
    applyDefinition(row.definition);
    setSavedSignature(draftSignature);
    setSelectedId(null);
    setPast([]);
    setFuture([]);
    message.success(`v${row.version} copied to the draft. Save the draft to keep it.`);
  }

  function onConnect(connection: Connection) {
    if (editingBlocked()) return;
    if (!connection.source || !connection.target) return;
    const sourceNode = nodes.find((node) => node.id === connection.source);
    const handle = connection.sourceHandle;
    const label =
      isLabeledBranchNode(sourceNode) && (handle === "true" || handle === "false")
        ? handle
        : undefined;
    pushHistory();
    setEdges((current) =>
      addEdge(
        {
          ...connection,
          id: edgeId(connection.source ?? "", connection.target ?? ""),
          label,
          sourceHandle: label,
        },
        current,
      ),
    );
  }

  function updateSelected(config: OperatorConfig, passOutput: boolean) {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, config, passOutput } } : node,
      ),
    );
  }

  function updateDisplayName(displayName: string) {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, displayName } } : node,
      ),
    );
  }

  function updateInputs(inputs: InputField[]) {
    if (editingBlocked()) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.data.operator === "start" ? { ...node, data: { ...node.data, inputs } } : node,
      ),
    );
  }

  function updateVariables(next: TaskVariable[]) {
    if (editingBlocked()) return;
    beginEditBatch();
    setVariables(next);
  }

  function updateDescription(description: string) {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, description } } : node,
      ),
    );
  }

  function updateTriggerRule(triggerRule: OperatorFlowNode["data"]["triggerRule"]) {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, triggerRule } } : node,
      ),
    );
  }

  function deleteSelected() {
    if (editingBlocked() || !selectedId) return;
    if (nodes.some((node) => node.id === selectedId && node.data.operator === "start")) return;
    pushHistory();
    const id = selectedId;
    setNodes((current) => current.filter((node) => node.id !== id));
    setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
    setEnvDraftRowsByNode((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setSelectedId(null);
  }

  function copySelected() {
    if (editingBlocked() || !selectedId) return;
    const source = nodes.find((node) => node.id === selectedId);
    const operator = source?.data.operator;
    if (!source || operator === undefined || operator === "start") return;
    clipboardRef.current = source;
    message.success("Node copied");
  }

  function pasteNode() {
    if (editingBlocked()) return;
    const source = clipboardRef.current;
    const operator = source?.data.operator;
    if (!source || operator === undefined || operator === "start") return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const placed = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    const node: OperatorFlowNode = {
      ...placed,
      id,
      position: { x: source.position.x + 48, y: source.position.y + 72 },
      data: pastedNodeData(source),
    };
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setFocusField(null);
  }

  function nodeDisplayName(node: OperatorFlowNode): string {
    return node.data.displayName?.trim() || operatorLabel(node.data.operator) || node.id;
  }

  function orderedEnvDraftIssues(): NodeValidationIssue[] {
    const ordered: NodeValidationIssue[] = [];
    for (const node of nodes) {
      const issue = envDraftIssuesByNode.get(node.id);
      if (issue) ordered.push(issue);
    }
    return ordered;
  }

  function orderedCanvasIssues(): NodeValidationIssue[] {
    const ordered: NodeValidationIssue[] = [];
    for (const node of nodes) {
      const issues = issuesByNode.get(node.id);
      if (issues) ordered.push(...issues);
    }
    return ordered;
  }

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

  function blockOnCanvasValidation(): boolean {
    const problem = publishError(nodes, edges, variables);
    const issues = orderedCanvasIssues();
    if (!problem && issues.length === 0) return false;
    return locateFirstIssue(issues, problem);
  }

  function blockOnNodeValidation(node: OperatorFlowNode): boolean {
    const issues = issuesByNode.get(node.id) ?? [];
    if (issues.length === 0) return false;
    return locateFirstIssue(issues);
  }

  async function debugRun() {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && blockOnCanvasValidation()) return;
    const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
    try {
      await runWithInputs({
        fields: startFields(definitionFromFlow(nodes, edges, variables)),
        okText: "Debug",
        submit: (inputs) => {
          setDebugging(true);
          const payload = onCanvas ? { definition, inputs } : { dag_version_id: targetId, inputs };
          return apiFetch(`/dags/${dagId}/debug`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).finally(() => setDebugging(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          announceRun(message, "Debug run", run.id);
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function dryRun() {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && blockOnCanvasValidation()) return;
    const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
    try {
      await runWithInputs({
        fields: startFields(definitionFromFlow(nodes, edges, variables)),
        okText: "Dry run",
        submit: (inputs) => {
          setDrying(true);
          const payload = onCanvas ? { definition, inputs } : { dag_version_id: targetId, inputs };
          return apiFetch(`/dags/${dagId}/dry-run`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).finally(() => setDrying(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          announceRun(message, "Dry run", run.id, "Operators were not executed.");
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function runPublished(row: VersionRow | null) {
    if (!row) {
      message.error("Publish a version before a formal run");
      return;
    }
    if (dirty) {
      message.error("Save the draft before running a published version");
      return;
    }
    try {
      const definition = parseDefinition(row.definition);
      await runWithInputs({
        fields: startFields(definition),
        okText: "Run",
        submit: (inputs) => {
          setTriggering(true);
          return apiFetch(`/dags/${dagId}/trigger`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ dag_version_id: row.id, inputs }),
          }).finally(() => setTriggering(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          announceRun(message, `Published v${row.version} run`, run.id);
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  function settingsTabDirty(tab: SettingsTab): boolean {
    if (tab === "general") return generalSettingsDirty;
    if (tab === "schedule") return scheduleDirty;
    return alertsDirty;
  }

  function openSettings() {
    setSettingsTab("general");
    setScheduleDirty(false);
    setAlertsDirty(false);
    setPendingSettingsAction(null);
    setSettingsOpen(true);
  }

  function resetGeneralSettings() {
    setTaskName(settingsBaseline.name);
    setTaskDescription(settingsBaseline.description);
    setConcurrency(settingsBaseline.concurrency);
    setFolderId(settingsBaseline.folderId);
  }

  function closeSettings() {
    setSettingsOpen(false);
    setPendingSettingsAction(null);
    setScheduleDirty(false);
    setAlertsDirty(false);
  }

  function requestCloseSettings() {
    if (settingsTabDirty(settingsTab)) {
      setPendingSettingsAction({ kind: "close", from: settingsTab });
      return;
    }
    closeSettings();
  }

  function requestSettingsTab(next: SettingsTab) {
    if (next === settingsTab) return;
    if (settingsTabDirty(settingsTab)) {
      setPendingSettingsAction({ kind: "switch", from: settingsTab, tab: next });
      return;
    }
    if (next !== "schedule") setScheduleDirty(false);
    if (next !== "alerts") setAlertsDirty(false);
    setSettingsTab(next);
  }

  function requestManageAccess() {
    if (settingsTabDirty(settingsTab)) {
      setPendingSettingsAction({ kind: "access", from: settingsTab });
      return;
    }
    setSettingsOpen(false);
    setScheduleDirty(false);
    setAlertsDirty(false);
    setAccessOpen(true);
  }

  function confirmDiscardSettings() {
    const action = pendingSettingsAction;
    if (!action) return;
    setPendingSettingsAction(null);
    if (action.from === "general") resetGeneralSettings();
    else if (action.from === "schedule") setScheduleDirty(false);
    else setAlertsDirty(false);
    if (action.kind === "close") {
      closeSettings();
      return;
    }
    if (action.kind === "access") {
      closeSettings();
      setAccessOpen(true);
      return;
    }
    if (action.tab !== "schedule") setScheduleDirty(false);
    if (action.tab !== "alerts") setAlertsDirty(false);
    setSettingsTab(action.tab);
  }

  async function saveTaskSettings() {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      message.error("Concurrency must be a whole number of at least 1");
      return;
    }
    setSavingSettings(true);
    try {
      const response = await apiFetch(`/dags/${dagId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: taskName.trim() || undefined,
          description: taskDescription.trim() || null,
          concurrency,
          folder_id: folderId,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const saved = parseSavedTaskSettings(body, {
        name: taskName.trim() || settingsBaseline.name,
        description: taskDescription.trim(),
        concurrency,
        folderId,
      });
      setTaskName(saved.name);
      setTaskDescription(saved.description);
      setConcurrency(saved.concurrency);
      setFolderId(saved.folderId);
      setSettingsBaseline(saved);
      closeSettings();
      message.success("Task settings saved");
      onTaskUpdated?.();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingSettings(false);
    }
  }

  async function tryRunNode() {
    if (!selectedId) return;
    const node = nodes.find((item) => item.id === selectedId);
    if (!node || node.data.operator === "start") {
      message.warning("The start node cannot be a Try run");
      return;
    }
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && blockOnNodeValidation(node)) return;
    const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
    try {
      await runWithInputs({
        fields: node.data.inputs ?? [],
        okText: "Try run",
        submit: (inputs) => {
          setTrying(true);
          const payload = onCanvas
            ? { node_id: node.id, definition, inputs }
            : { node_id: node.id, dag_version_id: targetId, inputs };
          return apiFetch(`/dags/${dagId}/try-run`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).finally(() => setTrying(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          message.success("Test started. Output opens below the canvas.");
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function archiveVersion(row: VersionRow) {
    setArchivingId(row.id);
    try {
      const response = await lease.fetch(`/dags/${dagId}/versions/${row.id}/archive`, {
        method: "POST",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const listed = await apiFetch(`/dags/${dagId}/versions`);
      const listedBody: unknown = await listed.json().catch(() => null);
      if (!listed.ok) {
        message.error(explain(listedBody, listed.status));
        return;
      }
      const rows = parseVersionRows(listedBody);
      if (!rows) {
        message.error(explain(listedBody, listed.status));
        return;
      }
      const active = activeVersionOption(rows);
      const fallback = defaultRunVersion(rows);
      setVersions(rows);
      setVersion(active ? active.version : null);
      const choice = versionChoiceRef.current;
      if (choice !== CANVAS_VERSION && liveVersionId(rows, choice) === null) {
        setVersionChoice(fallback ? fallback.id : CANVAS_VERSION);
        applyDefinition(fallback?.definition);
      }
      message.success(`Archived v${row.version}`);
      onTaskUpdated?.();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setArchivingId(null);
    }
  }

  async function saveDraft(): Promise<boolean> {
    if (editingBlocked()) return false;
    setSavingDraft(true);
    try {
      const envDraftIssues = orderedEnvDraftIssues();
      if (envDraftIssues.length > 0) {
        locateFirstIssue(envDraftIssues);
        return false;
      }
      const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
      const timeoutProblem = timeoutDefinitionError(definition);
      if (timeoutProblem) {
        message.error(timeoutProblem);
        return false;
      }
      const retryProblem = retryDefinitionError(definition);
      if (retryProblem) {
        message.error(retryProblem);
        return false;
      }
      const envProblem = envDefinitionError(definition);
      if (envProblem) {
        message.error(envProblem);
        return false;
      }
      const response = await lease.fetch(`/dags/${dagId}/draft`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return false;
      }
      const signature = canvasSignature(nodes, edges, variables);
      draftDefinitionRef.current = definition;
      setSavedSignature(signature);
      setDraftSignature(signature);
      setVersionChoice(CANVAS_VERSION);
      message.success("Draft saved");
      return true;
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setSavingDraft(false);
    }
  }

  async function openPublishModal() {
    if (archivedView || publishing) return;
    if (blockOnCanvasValidation()) return;
    setPublishSetActive(true);
    try {
      // Debug, dry-run, and try-run snapshots consume version numbers. Refresh
      // the backend's next_version so the confirmation matches the publish.
      const response = await apiFetch(`/dags/${dagId}`);
      const body: unknown = await response.json().catch(() => null);
      if (response.ok) setNextVersion(parseNextVersion(body));
    } catch {
      // Keep the last known value; the publish response still reports the created version.
    }
    setPublishModalOpen(true);
  }

  async function activateVersion(row: VersionRow) {
    setActivatingId(row.id);
    try {
      const response = await apiFetch(`/dags/${dagId}/versions/${row.id}/activate`, {
        method: "POST",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const listed = await apiFetch(`/dags/${dagId}/versions`);
      const listedBody: unknown = await listed.json().catch(() => null);
      const rows = parseVersionRows(listedBody);
      if (listed.ok && rows) {
        setVersions(rows);
        const active = activeVersionOption(rows);
        setVersion(active ? active.version : null);
      }
      message.success(`v${row.version} is now the active version`);
      onTaskUpdated?.();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setActivatingId(null);
    }
  }

  async function publish(setActive = true): Promise<boolean> {
    if (archivedView) return false;
    if (blockOnCanvasValidation()) return false;
    setPublishing(true);
    try {
      const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
      const response = await lease.fetch(`/dags/${dagId}/versions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition, set_active: setActive }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return false;
      }
      const published =
        body && typeof body === "object" && "version" in body && typeof body.version === "number"
          ? body.version
          : null;
      const publishedId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      const publishedActive =
        body !== null &&
        typeof body === "object" &&
        (body as { is_active?: unknown }).is_active === true;
      setPublishNotice(
        published === null
          ? null
          : { version: published, id: publishedId, isActive: publishedActive },
      );
      setPublishModalOpen(false);
      await load();
      onTaskUpdated?.();
      return true;
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setPublishing(false);
    }
  }

  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const selectedEntry = selected
    ? operatorCatalog.byId.get(selected.data.operator) ?? null
    : null;
  const dirty =
    canvasSignature(nodes, edges, variables) !== savedSignature ||
    nodes.some((node) => {
      const rows = envDraftRowsByNode[node.id];
      return rows !== undefined && envDraftRowsDirty(rows, node.data.config.env);
    });
  const workCount = nodes.filter((node) => node.data.operator !== "start").length;
  const runsCanvas = runsCurrentCanvas(dirty, versionChoice);
  const chosenVersion = runsCanvas
    ? null
    : versions.find((row) => row.id === versionChoice && row.archived !== true) ?? null;
  const tryHint = dirty
    ? "Unsaved edits. Tests this node with the configuration on the canvas. The result is stored on a debug run."
    : "Tests this node with the configuration on the canvas. The result is stored on a debug run.";
  const protectedIds = new Set(
    nodes.filter((node) => node.data.operator === "start").map((node) => node.id),
  );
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
  const viewingRow = viewingVersionRow();
  const readOnly = versionChoice !== CANVAS_VERSION || !lease.editable;
  const activeLive = activeVersionOption(versions);
  const nextPublishNumber = nextPublishVersion(nextVersion, versions);
  const firstPublish = activeLive === null;
  const publishedNoticeRow =
    publishNotice && publishNotice !== null
      ? versions.find((row) => row.id === publishNotice.id) ??
        (activeLive?.version === publishNotice.version ? activeLive : null)
      : null;
  const noticeIsActive =
    publishNotice && publishNotice !== null
      ? publishNotice.isActive || publishedNoticeRow?.is_active === true
      : true;
  const archiveTarget = canArchiveVersion(chosenVersion) ? chosenVersion : null;
  const canvasHint = !loading && workCount === 0 ? EMPTY_CANVAS_HINT : null;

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

  const runMenuItems: MenuProps["items"] = [
    {
      key: "test-draft",
      label: "Test Draft (unsaved)",
      description: archivedView
        ? "Archived versions are read-only"
        : versionChoice !== CANVAS_VERSION
          ? "Switch back to Draft to test the draft"
          : undefined,
      disabled: archivedView || versionChoice !== CANVAS_VERSION,
      onClick: () => void debugRun(),
    },
    {
      key: "dry-run",
      label: "Dry Run (no-op)",
      description: archivedView ? "Archived versions are read-only" : undefined,
      disabled: archivedView,
      onClick: () => void dryRun(),
    },
    { type: "divider" },
    ...(canTriggerTask
      ? [
          {
            key: "run-published",
            label: activeLive ? `Run Published v${activeLive.version}` : "Run Published (none yet)",
            description: archivedView
              ? "Archived versions cannot be run"
              : !activeLive
                ? "Publish a version first"
                : dirty
                  ? "Save or publish unsaved edits first"
                  : undefined,
            disabled: !activeLive || dirty || archivedView,
            onClick: () => void runPublished(activeLive),
          },
        ]
      : []),
  ];

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey) {
        const key = event.key.toLowerCase();
        if (key === "s") {
          event.preventDefault();
          if (!readOnly) void saveDraft();
          return;
        }
        if (key === "z" && !readOnly) {
          event.preventDefault();
          if (event.shiftKey) redo();
          else undo();
        }
        if (!readOnly && !isTypingTarget(event.target) && key === "c") {
          event.preventDefault();
          copySelected();
        }
        if (!readOnly && !isTypingTarget(event.target) && key === "v") {
          event.preventDefault();
          pasteNode();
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

  const admin = isGlobalAdmin(me);
  const folderSelection = designFolderOptions(folders, folderId, admin);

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
        publishing={publishing}
        onPublish={() => publish()}
        canPublish={canPublish && !archivedView}
        onSaveDraft={!readOnly ? saveDraft : undefined}
        savingDraft={savingDraft}
      />
      <PageHeader
        className={embedded ? "design-page-header design-page-header--embedded" : "design-page-header"}
        title={taskName || "Design"}
        tags={<Tag>Design</Tag>}
        description={designDescription(loading, version, error !== null, dirty)}
        extra={
          <div className="design-toolbar">
            <span className="design-target-label">Version</span>
            <div className="design-version-select">
              <Select<VersionChoice>
                aria-label="Version"
                loading={loading}
                style={{ width: "100%" }}
                value={versionChoice}
                onChange={(value) => {
                  if (value === CANVAS_VERSION) {
                    backToDraft();
                    return;
                  }
                  if (dirty) return;
                  const row = versions.find((item) => item.id === value);
                  if (!row) return;
                  setVersionChoice(row.id);
                  applyDefinition(row.definition);
                  setSavedSignature(signatureOf(row.definition));
                  setSelectedId(null);
                }}
                options={[
                  { value: CANVAS_VERSION, label: "Draft (editable)" },
                  ...versions.map((row) => ({
                    value: row.id,
                    label: versionOptionLabel(row),
                    disabled: dirty,
                    description: dirty ? "Save or publish draft to switch versions" : undefined,
                  })),
                ]}
              />
            </div>
            {dirty ? <Tag color="orange">Unsaved</Tag> : null}
            {!readOnly ? (
              <Button loading={savingDraft} onClick={() => void saveDraft()}>
                Save draft
              </Button>
            ) : null}
            {archiveTarget && canPublish ? (
              <Popconfirm
                title={`Archive v${archiveTarget.version}`}
                description="After archive, this version stays in the list as read-only and cannot be selected to run. Existing runs can still be viewed, and archive cannot be undone."
                okText="Archive"
                cancelText="Cancel"
                okButtonProps={{ danger: true }}
                onConfirm={() => archiveVersion(archiveTarget)}
              >
                <Button danger loading={archivingId === archiveTarget.id}>
                  Archive
                </Button>
              </Popconfirm>
            ) : null}
            <Button
              aria-label="Task settings"
              icon={<Settings />}
              disabled={loading}
              onClick={openSettings}
            >
              Settings
            </Button>
            <Dropdown menu={{ items: runMenuItems }} trigger={["click"]}>
              <Button
                aria-label="Run options"
                icon={<PlayCircle />}
                loading={debugging || drying || triggering}
              >
                Run <ChevronDown />
              </Button>
            </Dropdown>
            {!archivedView && canPublish ? (
              <Button type="primary" loading={publishing} onClick={openPublishModal}>
                Publish version
              </Button>
            ) : null}
          </div>
        }
      />
      <DesignLeaseBanner lease={lease} />
      {viewingRow ? (
        <Alert
          type="warning"
          showIcon
          className="read-only-banner"
          style={{ marginBottom: 12 }}
          title={`Viewing v${viewingRow.version}${viewingRow.archived ? " (archived)" : ""} (Read-only)`}
          description={
            viewingRow.archived
              ? "This version is archived. The canvas is locked. Go back to the draft to keep editing."
              : "This is a published snapshot. The canvas is locked. Go back to the draft to keep editing."
          }
          action={
            <Space>
              <Button size="small" onClick={backToDraft}>
                Back to Draft
              </Button>
              {!viewingRow.archived && viewingRow.is_active !== true && canPublish ? (
                <Button
                  size="small"
                  type="primary"
                  loading={activatingId === viewingRow.id}
                  disabled={activatingId !== null}
                  onClick={() => void activateVersion(viewingRow)}
                >
                  Set as active version
                </Button>
              ) : null}
              <Button
                size="small"
                type="primary"
                disabled={!lease.editable}
                onClick={() => restoreVersionToDraft(viewingRow)}
              >
                Restore to Draft
              </Button>
            </Space>
          }
        />
      ) : null}
      {publishNotice !== false && !dirty ? (
        <Alert
          type="success"
          showIcon
          closable={{ onClose: () => setPublishNotice(false) }}
          style={{ marginBottom: 12 }}
          title={
            publishNotice === null
              ? "Version published"
              : `Published v${publishNotice.version}`
          }
          description={
            noticeIsActive
              ? "The task now runs this snapshot. Save any further draft edits separately."
              : `Published v${publishNotice && publishNotice !== null ? publishNotice.version : ""} without changing the active version.`
          }
          action={
            <Space>
              {canTriggerTask ? (
                <Button
                  size="small"
                  type="primary"
                  disabled={publishedNoticeRow === null || triggering}
                  onClick={() => void runPublished(publishedNoticeRow)}
                >
                  {publishNotice === null
                    ? "Run now"
                    : `Run v${publishNotice.version} now`}
                </Button>
              ) : null}
              <Button size="small" onClick={() => requestNavigate(`/tasks/${dagId}?tab=run`)}>
                Open task
              </Button>
            </Space>
          }
        />
      ) : null}
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title="Could not load the canvas"
          description={error}
          action={
            <Button size="small" onClick={() => void load()}>
              Retry
            </Button>
          }
        />
      ) : null}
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
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
            gap: 8,
            minHeight: 0,
            position: "relative",
            overflow: "visible",
          }}
        >
          <CanvasRunProvider
            key={watchedRunId ?? "none"}
            dagId={Number(dagId)}
            runId={watchedRunId}
            onSelectRun={(runId) => setWatched({ dagId, runId })}
            onClose={() => setWatched(null)}
          >
            <CanvasValidationProvider
              issuesByNode={issuesByNode}
              validationTriggered={validationTriggered}
              connections={connections}
              showIssues={!readOnly}
            >
            <div className="design-canvas-row">
              <OperatorPalette
                readOnly={readOnly}
                nodeCount={workCount}
                entries={operatorCatalog.entries}
                onAdd={addOperator}
              />
              <div
                ref={canvasRef}
                className="design-canvas"
                data-testid="design-canvas"
                tabIndex={-1}
                style={{ opacity: loading ? 0.6 : 1, minWidth: 0 }}
              >
                <WatchedCanvas
                  nodes={nodes}
                  edges={edges}
                  operatorEntries={operatorCatalog.entries}
                  onNodesChange={(changes) => {
                    const allowedChanges = changes.filter((change) => {
                      if (change.type !== "remove") return true;
                      return !protectedIds.has(change.id);
                    });
                    const prevNodes = nodesRef.current;
                    nodesRef.current = applyNodeChanges(allowedChanges, prevNodes);
                    onNodesChange(allowedChanges);
                    const removedIds = allowedChanges
                      .filter((change) => change.type === "remove")
                      .map((change) => change.id);
                    if (removedIds.length > 0) {
                      setEnvDraftRowsByNode((current) => {
                        if (!removedIds.some((id) => id in current)) return current;
                        const next = { ...current };
                        for (const id of removedIds) delete next[id];
                        return next;
                      });
                    }
                    const nextSelected = nextSelectedIdFromChanges(
                      selectedIdRef.current,
                      prevNodes,
                      allowedChanges,
                    );
                    if (nextSelected !== undefined && nextSelected !== selectedIdRef.current) {
                      selectNode(nextSelected);
                    }
                  }}
                  onEdgesChange={(changes: EdgeChange[]) => {
                    if (changes.some((change) => change.type === "remove")) pushHistory();
                    onEdgesChange(changes);
                  }}
                  onConnect={onConnect}
                  onQuickAdd={quickAddOperator}
                  onAddAt={addOperatorAt}
                  onDropOperator={addOperatorAt}
                  quickAddToken={quickAddToken}
                  onAutoLayout={layoutCanvas}
                  onUndo={undo}
                  onRedo={redo}
                  onRegisterInsertPoint={registerInsertPoint}
                  canUndo={past.length > 0}
                  canRedo={future.length > 0}
                  onSelect={selectNode}
                  fitToken={fitToken}
                  hint={canvasHint}
                  readOnly={readOnly}
                />
              </div>
            </div>
            </CanvasValidationProvider>
          </CanvasRunProvider>
        </div>
        <aside
          id="design-inspector"
          ref={sidebarRef}
          aria-label="Node inspector"
          className={`design-inspector${inspectorOpen ? " is-open" : ""}`}
        >
          <div className="design-inspector__mobile-header">
            <span className="design-inspector__mobile-title">Inspector</span>
            <button
              type="button"
              className="design-inspector__close"
              aria-label="Close inspector"
              onClick={() => setInspectorOpen(false)}
            >
              <X aria-hidden="true" />
            </button>
          </div>
          {viewingRow ? (
            <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
              {`v${viewingRow.version} is read-only. Use Back to Draft in the banner to edit.`}
            </Typography.Paragraph>
          ) : null}
          {selected ? (
            <OperatorConfigForm
              key={selected.id}
              node={selected}
              nodes={nodes}
              edges={edges}
              catalog={buildPlaceholderCatalog({
                nodeId: selected.id,
                nodes,
                edges,
                variables,
                centralizedVariables: canLoadVariables ? centralizedVariables : [],
              })}
              connections={connections}
              operatorEntry={selectedEntry}
              operatorCatalogStatus={operatorCatalog.status}
              onChange={updateSelected}
              onDisplayName={updateDisplayName}
              onTriggerRule={updateTriggerRule}
              workdirRoot={workdirRoot}
              downstream={edges
                .filter((edge) => edge.source === selected.id)
                .map((edge) => {
                  const target = nodes.find((item) => item.id === edge.target);
                  return {
                    id: edge.target,
                    label:
                      target?.data.displayName?.trim() ||
                      target?.data.operator ||
                      "downstream",
                  };
                })}
              onDescription={updateDescription}
              onDelete={deleteSelected}
              variables={variables}
              scopedVariables={scopedVariables}
              variablesStatus={resolvedVariablesStatus}
              onInputsChange={updateInputs}
              onVariablesChange={updateVariables}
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
                versionChoice !== CANVAS_VERSION || selected.data.operator === "start"
                  ? undefined
                  : () => void tryRunNode()
              }
              trying={trying}
              tryHint={tryHint}
              readOnly={readOnly}
              validationIssues={selected ? issuesByNode.get(selected.id) ?? [] : []}
              validationTriggered={validationTriggered}
              focusField={focusField}
              envDraftRows={envDraftRowsByNode[selected.id]}
              onEnvDraftRowsChange={updateEnvDraftRows}
            />
          ) : (
            <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
              {viewingRow
                ? "Select a node to view its configuration."
                : "Select a node to edit its configuration. Add an operator from the left Operator Palette."}
            </Typography.Paragraph>
          )}
        </aside>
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
      <Drawer
        title="Task settings"
        open={settingsOpen}
        onClose={requestCloseSettings}
        width={480}
        footer={
          settingsTab === "general" ? (
            <div className="settings-drawer__footer">
              <Button onClick={requestCloseSettings}>Cancel</Button>
              <Button type="primary" loading={savingSettings} onClick={() => void saveTaskSettings()}>
                Save settings
              </Button>
            </div>
          ) : (
            <div className="settings-drawer__footer">
              <Button onClick={requestCloseSettings}>Cancel</Button>
            </div>
          )
        }
      >
        <div className="settings-drawer">
          <Tabs
            activeKey={settingsTab}
            onChange={(key) => requestSettingsTab(key as SettingsTab)}
            items={[
              {
                key: "general",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    General
                    {generalSettingsDirty ? <Tag color="orange">Unsaved</Tag> : null}
                  </span>
                ),
                children: (
                  <div className="settings-drawer">
                    {!embedded && permissions?.includes("task.manage_access") ? (
                      <Button icon={<KeyRound />} onClick={requestManageAccess}>
                        Manage task access
                      </Button>
                    ) : null}
                    <label className="inspector-field">
                      <span className="inspector-label">Task name</span>
                      <Input
                        value={taskName}
                        onChange={(event) => setTaskName(event.target.value)}
                      />
                    </label>
                    <label className="inspector-field">
                      <span className="inspector-label">Description</span>
                      <Input.TextArea
                        value={taskDescription}
                        autoSize={{ minRows: 2, maxRows: 5 }}
                        onChange={(event) => setTaskDescription(event.target.value)}
                      />
                    </label>
                    <label className="inspector-field">
                      <span className="inspector-label">Folder</span>
                      <Select<string>
                        aria-label="Folder"
                        loading={loading}
                        style={{ width: "100%" }}
                        value={folderId === null ? "" : String(folderId)}
                        onChange={(value) =>
                          setFolderId(
                            value === undefined || value === "" ? null : Number(value),
                          )
                        }
                        options={folderSelection.options}
                      />
                      <span className="inspector-hint">{designFolderHint(folderSelection)}</span>
                    </label>
                    <label className="inspector-field">
                      <span className="inspector-label">Concurrency</span>
                      <InputNumber
                        min={1}
                        precision={0}
                        value={concurrency}
                        onChange={(value) =>
                          setConcurrency(typeof value === "number" ? value : 1)
                        }
                        style={{ width: "100%" }}
                      />
                      <span className="inspector-hint">
                        Maximum simultaneous formal runs. Debug, dry runs, and single-node tests
                        do not count.
                      </span>
                    </label>
                  </div>
                ),
              },
              {
                key: "schedule",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    Schedule
                    {scheduleDirty ? <Tag color="orange">Unsaved</Tag> : null}
                  </span>
                ),
                children: activeLive ? (
                  <ScheduleSettings
                    taskId={dagId}
                    published
                    allowConfigure
                    onDirtyChange={setScheduleDirty}
                  />
                ) : (
                  <Alert
                    type="info"
                    showIcon
                    title="Schedule needs a published version"
                    description="Publish a version first, then the schedule becomes available here and on the task page."
                  />
                ),
              },
              {
                key: "alerts",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    Failure Alerts
                    {alertsDirty ? <Tag color="orange">Unsaved</Tag> : null}
                  </span>
                ),
                children: (
                  <FailureAlertsSettings
                    taskId={dagId}
                    allowConfigure={allowed}
                    onDirtyChange={setAlertsDirty}
                    onSaved={() => onTaskUpdated?.()}
                  />
                ),
              },
            ]}
          />
        </div>
      </Drawer>

      <Modal
        title={`Publish v${nextPublishNumber}`}
        open={publishModalOpen}
        onCancel={() => {
          if (!publishing) setPublishModalOpen(false);
        }}
        okText={`Publish v${nextPublishNumber}`}
        cancelText="Cancel"
        confirmLoading={publishing}
        cancelButtonProps={{ disabled: publishing }}
        onOk={() => {
          void publish(firstPublish ? true : publishSetActive);
        }}
      >
        <div className="flex flex-col gap-3">
          <p className="m-0 text-sm text-foreground">
            {activeLive
              ? `v${activeLive.version} is the current active version. Schedules and runners execute the active version.`
              : "No active version yet. The first published version becomes active automatically."}
          </p>
          <Checkbox
            checked={firstPublish ? true : publishSetActive}
            disabled={firstPublish || publishing}
            onChange={(event) => setPublishSetActive(event.target.checked)}
          >
            Set as active version (used by schedules and runners)
          </Checkbox>
          {!firstPublish ? (
            <p className="m-0 text-xs text-fg-muted">
              Uncheck to publish v{nextPublishNumber} without changing the active version v
              {activeLive?.version}.
            </p>
          ) : null}
        </div>
      </Modal>

      <Modal
        title="Discard unsaved changes?"
        open={pendingSettingsAction !== null}
        onCancel={() => setPendingSettingsAction(null)}
        okText="Discard changes"
        cancelText="Keep editing"
        okButtonProps={{ danger: true }}
        onOk={confirmDiscardSettings}
      >
        {pendingSettingsAction?.from === "schedule"
          ? "The schedule has unsaved changes. Switching tabs or closing settings will discard them."
          : pendingSettingsAction?.from === "alerts"
            ? "Failure alert settings have unsaved changes. Switching tabs or closing settings will discard them."
            : "Task settings have unsaved changes. Switching tabs or closing settings will discard them."}
      </Modal>
    </div>
    </OperatorCatalogProvider>
  );
}

function paramMissing(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}

function pluginRequiredIssues(
  node: OperatorFlowNode,
  entry: OperatorCatalogEntry,
): NodeValidationIssue[] {
  const issues: NodeValidationIssue[] = [];
  for (const param of entry.params) {
    if (!param.required) continue;
    const value = configValue(node.data.config, param);
    if (paramMissing(value)) {
      issues.push({
        nodeId: node.id,
        field: param.name,
        tab: "config",
        message: `${param.label} is required.`,
      });
    }
  }
  return issues;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.closest(".cm-editor, [contenteditable='true'], [role='textbox']") !== null;
}

function pointerIsOver(element: HTMLElement, event: WheelEvent): boolean {
  const box = element.getBoundingClientRect();
  return (
    event.clientX >= box.left &&
    event.clientX < box.right &&
    event.clientY >= box.top &&
    event.clientY < box.bottom
  );
}

function scrollableField(target: EventTarget | null, sidebar: HTMLElement, event: WheelEvent): Element | null {
  let node: Node | null = target instanceof Node ? target : null;
  if (node instanceof Text) node = node.parentElement;
  while (node instanceof Element && node !== sidebar) {
    if (sidebar.contains(node) && elementCanScroll(node, event.deltaX, event.deltaY)) return node;
    node = node.parentElement;
  }
  return null;
}

function elementCanScroll(element: Element, deltaX: number, deltaY: number): boolean {
  const style = getComputedStyle(element);
  const scrollsY = style.overflowY === "auto" || style.overflowY === "scroll" || style.overflowY === "overlay";
  const scrollsX = style.overflowX === "auto" || style.overflowX === "scroll" || style.overflowX === "overlay";
  if (scrollsY && deltaY > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1) return true;
  if (scrollsY && deltaY < 0 && element.scrollTop > 0) return true;
  if (scrollsX && deltaX > 0 && element.scrollLeft + element.clientWidth < element.scrollWidth - 1) return true;
  if (scrollsX && deltaX < 0 && element.scrollLeft > 0) return true;
  return false;
}

function WatchedCanvas(props: Omit<Parameters<typeof DesignCanvas>[0], "onInspect">) {
  const watched = useCanvasRun();
  return <DesignCanvas {...props} onInspect={(nodeId) => watched?.openNode(nodeId)} />;
}

function designDescription(
  loading: boolean,
  version: number | null,
  failed: boolean,
  dirty: boolean,
): string {
  if (loading) return "Loading the canvas.";
  if (failed && version === null) return "The canvas could not be loaded.";
  if (dirty) {
    return "Draft has changes not yet saved. Test Draft and Dry Run use this canvas, not a published version.";
  }
  if (version === null) {
    return "Draft only. Publish a version before a formal run or a schedule.";
  }
  return `Draft is saved. Active version is v${version}. Pick a version above to view it read-only.`;
}

function signatureOf(definition: unknown): string {
  const flow = flowFromDefinition(definition);
  return canvasSignature(flow.nodes, flow.edges, flow.variables);
}

function runsCurrentCanvas(dirty: boolean, versionChoice: VersionChoice): boolean {
  return dirty || versionChoice === CANVAS_VERSION;
}

function parseDraftDefinition(body: unknown): unknown | null {
  if (!body || typeof body !== "object" || !("definition" in body)) return null;
  const definition = (body as { definition: unknown }).definition;
  if (!definition || typeof definition !== "object") return null;
  return definition;
}

function parseWorkdirRoot(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("workdir_root" in body)) return null;
  const root = (body as { workdir_root: unknown }).workdir_root;
  return typeof root === "string" && root !== "" ? root : null;
}

function parseVersionRows(body: unknown): VersionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: VersionRow[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const parsed = parseVersionOption(item);
    if (!parsed) continue;
    const definition = (item as { definition?: unknown }).definition;
    rows.push({ ...parsed, definition });
  }
  return rows;
}

function liveVersionId(rows: VersionRow[], choice: VersionChoice): number | null {
  if (choice === CANVAS_VERSION) return null;
  const row = rows.find((item) => item.id === choice);
  if (!row || row.archived) return null;
  return row.id;
}

function announceRun(
  message: ReturnType<typeof App.useApp>["message"],
  label: string,
  runId: number | null,
  note?: string,
) {
  if (runId === null) {
    message.success(note ? `${label} started. ${note}` : `${label} started`);
    return;
  }
  const lead = note
    ? `${label} ${runId} is on the canvas. ${note}`
    : `${label} ${runId} is on the canvas.`;
  message.success({
    duration: 6,
    content: <FollowUp lead={lead} href={`/runs/${runId}`} label="Open run detail" />,
  });
}

function parseSavedTaskSettings(body: unknown, fallback: SettingsBaseline): SettingsBaseline {
  if (!body || typeof body !== "object") return fallback;
  const row = body as Record<string, unknown>;
  return {
    name: typeof row.name === "string" ? row.name : fallback.name,
    description: typeof row.description === "string" ? row.description : "",
    concurrency: typeof row.concurrency === "number" ? row.concurrency : fallback.concurrency,
    folderId:
      "folder_id" in row
        ? typeof row.folder_id === "number"
          ? row.folder_id
          : null
        : fallback.folderId,
  };
}

function explain(body: unknown, status: number): string {
  const locked = designLockRejection(body);
  if (locked) return locked;
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    if (body.detail === "empty graph" || body.detail === "empty graph cannot be published") {
      return "An empty graph cannot be published, debugged, or used for a Dry run";
    }
    if (body.detail === "version is archived") return "This version is archived and cannot be selected";
    if (body.detail === "version not found") return "Version not found";
    if (body.detail === "start node cannot be try-run") return "The start node cannot be a Try run";
    if (body.detail === "node not found") return "This node is not in the selected version";
    if (body.detail === "node is not an operator") return "This node is not an operator that can be a Try run";
    return body.detail;
  }
  return `Request failed (${status})`;
}
