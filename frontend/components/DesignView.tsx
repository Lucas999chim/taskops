"use client";

import { apiFetch } from "@/lib/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { addEdge, useEdgesState, useNodesState, type Connection, type Edge } from "@xyflow/react";
import { Alert, App, Breadcrumb, Button, Popconfirm, Select, Tag, Typography } from "antd";
import Link from "next/link";
import { CanvasRunBanner, CanvasRunProvider, useCanvasRun } from "@/components/CanvasRunWatch";
import { DesignCanvas, type CanvasHint, type NodeFocus } from "@/components/DesignCanvas";
import { DesignLeaseBanner, useDesignLease } from "@/components/DesignLease";
import { DesignLeaveGuard } from "@/components/DesignLeaveGuard";
import { Forbidden } from "@/components/Forbidden";
import { OperatorConfigForm } from "@/components/OperatorConfigForm";
import { InputFieldsTable, VariablesTable } from "@/components/RunInputsEditor";
import { useRunInputsModal } from "@/components/RunInputsForm";
import { FollowUp } from "@/components/FollowUp";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import { useConnectionLists } from "@/lib/connectionCatalog";
import { designLockRejection } from "@/lib/designLease";
import { canConfigure } from "@/lib/session";
import {
  OPERATORS,
  operatorLabel,
  serializeDefinition,
  type OperatorConfig,
  type OperatorName,
} from "@/lib/dagDefinition";
import { startFields, type InputField, type TaskVariable } from "@/lib/runInputs";
import {
  canvasSignature,
  definitionFromFlow,
  edgeId,
  flowFromDefinition,
  freshNode,
  nextNodeId,
  publishError,
  type OperatorFlowNode,
} from "@/lib/dagFlow";
import { buildPlaceholderCatalog } from "@/lib/placeholderCatalog";


const CANVAS_VERSION = "canvas";

const EMPTY_CANVAS_HINT: CanvasHint = {
  title: "Start here",
  steps: [
    "Click an operator above to add it",
    "Drag from Start to connect, then select a node to configure",
    "Publish, then open the task to run it or change settings",
  ],
};

type VersionChoice = number | typeof CANVAS_VERSION;

type VersionRow = {
  id: number;
  version: number;
  definition: unknown;
  archived?: boolean;
};

export function DesignView({ dagId }: { dagId: string }) {
  const { message } = App.useApp();
  const { requestNavigate } = useLeaveGuard();
  const { me, ready } = useSession();
  const allowed = Boolean(me && canConfigure(me.role));
  const [taskName, setTaskName] = useState("");
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [version, setVersion] = useState<number | null>(null);
  const [versionChoice, setVersionChoice] = useState<VersionChoice>(CANVAS_VERSION);
  const versionChoiceRef = useRef<VersionChoice>(versionChoice);
  const sidebarRef = useRef<HTMLElement>(null);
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
      if (element && !sidebar.contains(element) && element.closest("[data-source-editor-layer]")) return;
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
  const [workdirRoot, setWorkdirRoot] = useState<string | null>(null);
  const [savedSignature, setSavedSignature] = useState(() => canvasSignature([], [], []));
  const [draftSignature, setDraftSignature] = useState(() => canvasSignature([], [], []));
  const { runWithInputs, modal: inputsModal } = useRunInputsModal();
  const connections = useConnectionLists();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [drying, setDrying] = useState(false);
  const [trying, setTrying] = useState(false);
  const [archivingId, setArchivingId] = useState<number | null>(null);
  const [fitToken, setFitToken] = useState(0);
  const [nodeFocus, setNodeFocus] = useState<NodeFocus | null>(null);
  const [publishNotice, setPublishNotice] = useState<number | null | false>(false);
  const [watched, setWatched] = useState<{ dagId: string; runId: number } | null>(null);
  const watchedRunId = watched?.dagId === dagId ? watched.runId : null;

  const applyDefinition = useCallback((definition: unknown) => {
    const flow = flowFromDefinition(definition);
    setSavedSignature(canvasSignature(flow.nodes, flow.edges, flow.variables));
    setNodes(flow.nodes);
    setEdges(flow.edges);
    setVariables(flow.variables);
    setSelectedId(null);
    setFitToken((value) => value + 1);
  }, [setEdges, setNodes]);

  const load = useCallback(async (): Promise<boolean> => {
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, versionResponse, draftResponse] = await Promise.all([
        apiFetch(`/dags/${dagId}`),
        apiFetch(`/dags/${dagId}/versions`),
        apiFetch(`/dags/${dagId}/draft`),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const versionBody: unknown = await versionResponse.json().catch(() => null);
      const draftBody: unknown = await draftResponse.json().catch(() => null);
      if (!taskResponse.ok) {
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
      if (taskBody && typeof taskBody === "object" && "name" in taskBody && typeof taskBody.name === "string") {
        setTaskName(taskBody.name);
      }
      const rows = parseVersionRows(versionBody);
      if (!rows) {
        setError(explain(versionBody, versionResponse.status));
        return false;
      }
      const latest = latestLiveVersion(rows);
      const draft = parseDraftDefinition(draftBody);
      setWorkdirRoot(parseWorkdirRoot(draftBody));
      setVersions(rows);
      setVersion(latest ? latest.version : null);
      if (draft) {
        setDraftSignature(signatureOf(draft));
        setVersionChoice(CANVAS_VERSION);
        applyDefinition(draft);
      } else {
        setDraftSignature(canvasSignature([], [], []));
        setVersionChoice(latest ? latest.id : CANVAS_VERSION);
        applyDefinition(latest?.definition);
      }
      setHasLoaded(true);
      return true;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setLoading(false);
    }
  }, [applyDefinition, dagId]);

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

  function viewingArchived(): boolean {
    if (versionChoice === CANVAS_VERSION) return false;
    return versions.some((row) => row.id === versionChoice && row.archived === true);
  }

  function editingBlocked(): boolean {
    return viewingArchived() || !lease.editable;
  }

  function addOperator(operator: OperatorName) {
    if (editingBlocked()) return;
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(operator, Number.isFinite(index) ? index : nodes.length + 1);
    node.id = id;
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setNodeFocus((current) => ({ id, seq: (current?.seq ?? 0) + 1 }));
  }

  function onConnect(connection: Connection) {
    if (editingBlocked()) return;
    if (!connection.source || !connection.target) return;
    const sourceNode = nodes.find((node) => node.id === connection.source);
    const handle = connection.sourceHandle;
    const label =
      sourceNode?.data.operator === "branch" && (handle === "true" || handle === "false")
        ? handle
        : undefined;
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
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, config, passOutput } } : node,
      ),
    );
  }

  function updateDisplayName(displayName: string) {
    if (editingBlocked() || !selectedId) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, displayName } } : node,
      ),
    );
  }

  function updateInputs(inputs: InputField[]) {
    if (editingBlocked()) return;
    setNodes((current) =>
      current.map((node) =>
        node.data.operator === "start" ? { ...node, data: { ...node.data, inputs } } : node,
      ),
    );
  }

  function updateVariables(next: TaskVariable[]) {
    if (editingBlocked()) return;
    setVariables(next);
  }

  function updateDescription(description: string) {
    if (editingBlocked() || !selectedId) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, description } } : node,
      ),
    );
  }

  function deleteSelected() {
    if (editingBlocked() || !selectedId) return;
    if (nodes.some((node) => node.id === selectedId && node.data.operator === "start")) return;
    const id = selectedId;
    setNodes((current) => current.filter((node) => node.id !== id));
    setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
    setSelectedId(null);
  }

  function copySelected() {
    if (editingBlocked() || !selectedId) return;
    const source = nodes.find((node) => node.id === selectedId);
    if (!source || source.data.operator === "start") return;
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const placed = freshNode(source.data.operator, Number.isFinite(index) ? index : nodes.length + 1);
    const node: OperatorFlowNode = {
      ...placed,
      id,
      data: {
        operator: source.data.operator,
        config: {
          ...source.data.config,
          env: source.data.config.env ? { ...source.data.config.env } : undefined,
        },
        passOutput: source.data.passOutput,
        displayName: source.data.displayName,
        description: source.data.description,
        inputs: [],
      },
    };
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setNodeFocus((current) => ({ id, seq: (current?.seq ?? 0) + 1 }));
  }

  async function debugRun() {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas) {
      const problem = publishError(nodes, edges, variables);
      if (problem) {
        message.error(problem);
        return;
      }
    }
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
    if (onCanvas) {
      const problem = publishError(nodes, edges, variables);
      if (problem) {
        message.error(problem);
        return;
      }
    }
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
    if (onCanvas) {
      const problem = publishError([node], [], variables);
      if (problem) {
        message.error(problem);
        return;
      }
    }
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
          announceRun(message, "Try run", run.id);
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
      const latest = latestLiveVersion(rows);
      setVersions(rows);
      setVersion(latest ? latest.version : null);
      const choice = versionChoiceRef.current;
      if (choice !== CANVAS_VERSION && liveVersionId(rows, choice) === null) {
        setVersionChoice(latest ? latest.id : CANVAS_VERSION);
        applyDefinition(latest?.definition);
      }
      message.success(`Archived v${row.version}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setArchivingId(null);
    }
  }

  async function saveDraft() {
    if (editingBlocked()) return;
    setSavingDraft(true);
    try {
      const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
      const response = await lease.fetch(`/dags/${dagId}/draft`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const signature = canvasSignature(nodes, edges, variables);
      setSavedSignature(signature);
      setDraftSignature(signature);
      setVersionChoice(CANVAS_VERSION);
      message.success("Draft saved");
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingDraft(false);
    }
  }

  async function publish(): Promise<boolean> {
    if (viewingArchived()) return false;
    const problem = publishError(nodes, edges, variables);
    if (problem) {
      message.error(problem);
      return false;
    }
    setPublishing(true);
    try {
      const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
      const response = await lease.fetch(`/dags/${dagId}/versions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition }),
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
      setPublishNotice(published);
      await load();
      return true;
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setPublishing(false);
    }
  }

  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const dirty = canvasSignature(nodes, edges, variables) !== savedSignature;
  if (dirty && versionChoice !== CANVAS_VERSION) {
    setVersionChoice(CANVAS_VERSION);
  }
  const workCount = nodes.filter((node) => node.data.operator !== "start").length;
  const runsCanvas = runsCurrentCanvas(dirty, versionChoice);
  const chosenVersion = runsCanvas
    ? null
    : versions.find((row) => row.id === versionChoice && row.archived !== true) ?? null;
  const tryHint = chosenVersion
    ? `Runs this operator with the configuration in v${chosenVersion.version}. The result is stored on a debug run.`
    : dirty
      ? "Unsaved edits. Runs this operator with the configuration on the canvas. The result is stored on a debug run."
      : "Runs this operator with the configuration on the canvas. The result is stored on a debug run.";
  const protectedIds = new Set(
    nodes.filter((node) => node.data.operator === "start").map((node) => node.id),
  );
  const archivedView =
    !runsCanvas && versions.some((row) => row.id === versionChoice && row.archived === true);
  const lease = useDesignLease({
    dagId,
    inScope: allowed && hasLoaded,
    archived: archivedView,
    onTenureStart: load,
  });
  const readOnly = archivedView || !lease.editable;
  const latestLive = latestLiveVersion(versions);
  const archiveTarget =
    chosenVersion && latestLive && chosenVersion.id !== latestLive.id ? chosenVersion : null;
  const canvasHint = !loading && workCount === 0 ? EMPTY_CANVAS_HINT : null;

  if (ready && !allowed) return <Forbidden />;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "calc(100vh - 120px)",
        minHeight: 560,
      }}
    >
      {inputsModal}
      <DesignLeaveGuard
        dagId={dagId}
        dirty={dirty}
        publishing={publishing}
        onPublish={() => publish()}
      />
      <Breadcrumb
        style={{ marginBottom: 8 }}
        items={[
          { title: <Link href="/tasks">Tasks</Link> },
          ...(taskName
            ? [{ title: <Link href={`/tasks/${dagId}`}>{taskName}</Link> }]
            : []),
          { title: "Design" },
        ]}
      />
      <PageHeader
        className="design-page-header"
        title={taskName || "Design"}
        tags={<Tag>Design</Tag>}
        description={designDescription(loading, version, error !== null, dirty)}
        extra={
          <div className="design-toolbar">
            <span className="design-target-label">Version</span>
            <Select<VersionChoice>
              aria-label="Version"
              style={{ width: 208 }}
              value={runsCanvas ? CANVAS_VERSION : versionChoice}
              onChange={(value) => {
                if (dirty && value !== CANVAS_VERSION) return;
                if (value === CANVAS_VERSION) {
                  if (viewingArchived()) setSavedSignature(draftSignature);
                  setVersionChoice(CANVAS_VERSION);
                  return;
                }
                const row = versions.find((item) => item.id === value);
                if (!row) return;
                setVersionChoice(row.id);
                applyDefinition(row.definition);
              }}
              options={[
                ...versions.map((row) => ({
                  value: row.id,
                  label: versionMenuLabel(row),
                  disabled: dirty,
                })),
                { value: CANVAS_VERSION, label: "Draft" },
              ]}
            />
            {dirty ? <Tag>Unsaved</Tag> : null}
            {dirty && !readOnly ? (
              <Button loading={savingDraft} onClick={() => void saveDraft()}>
                Save draft
              </Button>
            ) : null}
            {archiveTarget ? (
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
            {archivedView ? null : (
              <Button loading={debugging} onClick={() => void debugRun()}>
                Debug
              </Button>
            )}
            {archivedView ? null : (
              <Button loading={drying} onClick={() => void dryRun()}>
                Dry run
              </Button>
            )}
            {archivedView ? null : (
              <Button type="primary" loading={publishing} onClick={() => void publish()}>
                Publish version
              </Button>
            )}
          </div>
        }
      />
      <DesignLeaseBanner lease={lease} onExit={() => requestNavigate(`/tasks/${dagId}`)} />
      {publishNotice !== false && !dirty ? (
        <Alert
          type="success"
          showIcon
          closable={{ onClose: () => setPublishNotice(false) }}
          style={{ marginBottom: 12 }}
          title={publishNotice === null ? "Version published" : `Published v${publishNotice}`}
          description="Open the task to run this version. Concurrency and schedule are in Settings on that page."
          action={
            <Button size="small" type="primary" onClick={() => requestNavigate(`/tasks/${dagId}`)}>
              Open task
            </Button>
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
      <div style={{ display: "flex", gap: 16, alignItems: "stretch", flex: 1, minHeight: 0 }}>
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
            gap: 8,
            minHeight: 0,
            position: "relative",
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Typography.Text type="secondary" style={{ fontSize: 13, lineHeight: "20px" }}>
              Add
            </Typography.Text>
            {OPERATORS.map((operator) => (
              <Button
                key={operator}
                size="small"
                disabled={readOnly}
                onClick={() => addOperator(operator)}
              >
                {operatorLabel(operator)}
              </Button>
            ))}
            <Typography.Text type="secondary" style={{ marginLeft: "auto", fontSize: 13, lineHeight: "20px" }}>
              {operatorCountLabel(workCount)}
            </Typography.Text>
          </div>
          <CanvasRunProvider key={watchedRunId ?? "none"} runId={watchedRunId}>
            <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 8 }}>
              <CanvasRunBanner
                nodeIds={nodes.map((node) => node.id)}
                onDismiss={() => setWatched(null)}
              />
              <div className="design-canvas" style={{ opacity: loading ? 0.6 : 1 }}>
                <WatchedCanvas
                  nodes={nodes}
                  edges={edges}
                  onNodesChange={(changes) => {
                    onNodesChange(
                      changes.filter((change) => {
                        if (change.type !== "remove") return true;
                        return !protectedIds.has(change.id);
                      }),
                    );
                  }}
                  onEdgesChange={onEdgesChange}
                  onConnect={onConnect}
                  onSelect={setSelectedId}
                  fitToken={fitToken}
                  nodeFocus={nodeFocus}
                  hint={canvasHint}
                  readOnly={readOnly}
                />
              </div>
            </div>
          </CanvasRunProvider>
        </div>
        <aside
          ref={sidebarRef}
          style={{
            width: 320,
            flex: "0 0 320px",
            position: "relative",
            zIndex: 1,
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: 16,
            overflow: "auto",
            overscrollBehavior: "contain",
            minHeight: 0,
          }}
        >
          {archivedView ? (
            <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
              This archived version is read-only.
            </Typography.Paragraph>
          ) : null}
          {selected ? (
            <OperatorConfigForm
              key={selected.id}
              node={selected}
              nodes={nodes}
              catalog={buildPlaceholderCatalog({
                nodeId: selected.id,
                nodes,
                edges,
                variables,
              })}
              connections={connections}
              onChange={updateSelected}
              onDisplayName={updateDisplayName}
              workdirRoot={workdirRoot}
              onDescription={updateDescription}
              onDelete={deleteSelected}
              onCopy={selected.data.operator === "start" ? undefined : copySelected}
              onTryRun={
                archivedView || selected.data.operator === "start"
                  ? undefined
                  : () => void tryRunNode()
              }
              trying={trying}
              tryHint={tryHint}
              readOnly={readOnly}
            />
          ) : (
            <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
              {archivedView
                ? "Select a node to view its configuration."
                : "Select a node to edit its configuration. Add an operator from the row above the canvas."}
            </Typography.Paragraph>
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 16, marginTop: 16 }}>
            <InputFieldsTable
              fields={nodes.find((node) => node.data.operator === "start")?.data.inputs ?? []}
              onChange={updateInputs}
              readOnly={readOnly}
            />
            <VariablesTable variables={variables} onChange={updateVariables} readOnly={readOnly} />
          </div>
        </aside>
      </div>
    </div>
  );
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

function operatorCountLabel(count: number): string {
  if (count === 0) return "No operators";
  if (count === 1) return "1 operator";
  return `${count} operators`;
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
    return "Unsaved edits. Debug, Dry run, and Try run use the current canvas, not a published version.";
  }
  if (version === null) {
    return "Nothing published yet. Debug and Dry run use the canvas. Publish before a formal run.";
  }
  return `Latest v${version}. Debug and Dry run follow the version menu. Settings and formal runs are on the task page.`;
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
    const row = item as VersionRow;
    if (typeof row.id !== "number" || typeof row.version !== "number") continue;
    rows.push({ ...row, archived: row.archived === true });
  }
  return rows;
}

function latestLiveVersion(rows: VersionRow[]): VersionRow | null {
  return rows.reduce<VersionRow | null>((best, row) => {
    if (row.archived) return best;
    if (!best || row.version > best.version) return row;
    return best;
  }, null);
}

function liveVersionId(rows: VersionRow[], choice: VersionChoice): number | null {
  if (choice === CANVAS_VERSION) return null;
  const row = rows.find((item) => item.id === choice);
  if (!row || row.archived) return null;
  return row.id;
}

function versionMenuLabel(row: VersionRow): string {
  return row.archived ? `v${row.version} · Archived` : `v${row.version}`;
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
