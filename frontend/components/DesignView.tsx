"use client";

import { apiFetch } from "@/lib/api";
import { useCallback, useEffect, useState } from "react";
import { addEdge, useEdgesState, useNodesState, type Connection, type Edge } from "@xyflow/react";
import { Alert, App, Breadcrumb, Button, Popconfirm, Popover, Select, Tag, Typography } from "antd";
import Link from "next/link";
import { CanvasRunBanner, CanvasRunProvider, useCanvasRun } from "@/components/CanvasRunWatch";
import { DesignCanvas, type CanvasHint } from "@/components/DesignCanvas";
import { DesignLeaveGuard } from "@/components/DesignLeaveGuard";
import { Forbidden } from "@/components/Forbidden";
import { OperatorConfigForm } from "@/components/OperatorConfigForm";
import { FollowUp } from "@/components/FollowUp";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import { canConfigure } from "@/lib/session";
import { OPERATORS, operatorLabel, type OperatorConfig, type OperatorName } from "@/lib/dagDefinition";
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
  const [nodes, setNodes, onNodesChange] = useNodesState<OperatorFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [savedSignature, setSavedSignature] = useState(() => canvasSignature([], []));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [drying, setDrying] = useState(false);
  const [trying, setTrying] = useState(false);
  const [archivingId, setArchivingId] = useState<number | null>(null);
  const [fitToken, setFitToken] = useState(0);
  const [publishNotice, setPublishNotice] = useState<number | null | false>(false);
  const [watched, setWatched] = useState<{ dagId: string; runId: number } | null>(null);
  const watchedRunId = watched?.dagId === dagId ? watched.runId : null;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, versionResponse] = await Promise.all([
        apiFetch(`/dags/${dagId}`),
        apiFetch(`/dags/${dagId}/versions`),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const versionBody: unknown = await versionResponse.json().catch(() => null);
      if (!taskResponse.ok) {
        setError(explain(taskBody, taskResponse.status));
        return;
      }
      if (!versionResponse.ok) {
        setError(explain(versionBody, versionResponse.status));
        return;
      }
      if (taskBody && typeof taskBody === "object" && "name" in taskBody && typeof taskBody.name === "string") {
        setTaskName(taskBody.name);
      }
      const rows = parseVersionRows(versionBody);
      if (!rows) {
        setError(explain(versionBody, versionResponse.status));
        return;
      }
      const latest = latestLiveVersion(rows);
      const flow = flowFromDefinition(latest?.definition);
      setVersions(rows);
      setVersion(latest ? latest.version : null);
      setVersionChoice(latest ? latest.id : CANVAS_VERSION);
      setSavedSignature(canvasSignature(flow.nodes, flow.edges));
      setNodes(flow.nodes);
      setEdges(flow.edges);
      setSelectedId(null);
      setFitToken((value) => value + 1);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, [dagId, setEdges, setNodes]);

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

  function addOperator(operator: OperatorName) {
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(operator, Number.isFinite(index) ? index : nodes.length + 1);
    node.id = id;
    setNodes((current) => [...current, node]);
    setSelectedId(id);
  }

  function onConnect(connection: Connection) {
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
    if (!selectedId) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, config, passOutput } } : node,
      ),
    );
  }

  function updateDisplayName(displayName: string) {
    if (!selectedId) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, displayName } } : node,
      ),
    );
  }

  function updateDescription(description: string) {
    if (!selectedId) return;
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, description } } : node,
      ),
    );
  }

  function deleteSelected() {
    if (!selectedId) return;
    if (nodes.some((node) => node.id === selectedId && node.data.operator === "start")) return;
    const id = selectedId;
    setNodes((current) => current.filter((node) => node.id !== id));
    setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
    setSelectedId(null);
  }

  async function debugRun() {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && nodes.every((node) => node.data.operator === "start")) {
      message.warning("There are no operator nodes yet, so this cannot be debugged");
      return;
    }
    if (onCanvas) {
      const problem = publishError(nodes, edges);
      if (problem) {
        message.error(problem);
        return;
      }
    }
    setDebugging(true);
    try {
      const payload = onCanvas
        ? { definition: definitionFromFlow(nodes, edges) }
        : { dag_version_id: targetId };
      const response = await apiFetch(`/dags/${dagId}/debug`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const runId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (runId !== null) setWatched({ dagId, runId });
      announceRun(message, "Debug run", runId);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setDebugging(false);
    }
  }

  async function dryRun() {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && nodes.every((node) => node.data.operator === "start")) {
      message.warning("There are no operator nodes yet, so this cannot be dry-run");
      return;
    }
    if (onCanvas) {
      const problem = publishError(nodes, edges);
      if (problem) {
        message.error(problem);
        return;
      }
    }
    setDrying(true);
    try {
      const payload = onCanvas
        ? { definition: definitionFromFlow(nodes, edges) }
        : { dag_version_id: targetId };
      const response = await apiFetch(`/dags/${dagId}/dry-run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const runId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (runId !== null) setWatched({ dagId, runId });
      announceRun(message, "Dry run", runId, "Operators were not executed.");
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setDrying(false);
    }
  }

  async function tryRunNode() {
    if (!selectedId) return;
    const node = nodes.find((item) => item.id === selectedId);
    if (!node || node.data.operator === "start") {
      message.warning("The start node cannot be try-run");
      return;
    }
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas) {
      const problem = publishError([node], []);
      if (problem) {
        message.error(problem);
        return;
      }
    }
    setTrying(true);
    try {
      const payload = onCanvas
        ? { node_id: node.id, definition: definitionFromFlow(nodes, edges) }
        : { node_id: node.id, dag_version_id: targetId };
      const response = await apiFetch(`/dags/${dagId}/try-run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const runId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (runId !== null) setWatched({ dagId, runId });
      announceRun(message, "Try run", runId);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setTrying(false);
    }
  }

  async function archiveVersion(row: VersionRow) {
    setArchivingId(row.id);
    try {
      const response = await apiFetch(`/dags/${dagId}/versions/${row.id}/archive`, {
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
      setVersionChoice((choice) => {
        if (choice === CANVAS_VERSION) return choice;
        if (liveVersionId(rows, choice) !== null) return choice;
        return latest ? latest.id : CANVAS_VERSION;
      });
      message.success(`Archived v${row.version}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setArchivingId(null);
    }
  }

  async function publish(): Promise<boolean> {
    const problem = publishError(nodes, edges);
    if (problem) {
      message.error(problem);
      return false;
    }
    setPublishing(true);
    try {
      const definition = definitionFromFlow(nodes, edges);
      const response = await apiFetch(`/dags/${dagId}/versions`, {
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
  const dirty = canvasSignature(nodes, edges) !== savedSignature;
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
  const latestVersionNumber = latestLiveVersion(versions)?.version ?? 0;
  const olderVersions = versions.filter(
    (row) => row.archived === true || row.version < latestVersionNumber,
  );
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
            <span className="design-target-label">Debug target</span>
            <Select<VersionChoice>
              aria-label="Debug target"
              style={{ width: 208 }}
              value={runsCanvas ? CANVAS_VERSION : versionChoice}
              onChange={(value) => {
                if (dirty && value !== CANVAS_VERSION) return;
                if (typeof value === "number" && versions.some((row) => row.id === value && row.archived)) {
                  return;
                }
                setVersionChoice(value);
              }}
              options={[
                ...versions.map((row) => ({
                  value: row.id,
                  label: versionMenuLabel(row),
                  disabled: dirty || row.archived === true,
                })),
                { value: CANVAS_VERSION, label: "Current canvas" },
              ]}
            />
            {dirty ? <Tag>Unsaved</Tag> : null}
            {olderVersions.length > 0 ? (
              <Popover
                trigger="click"
                placement="bottomRight"
                title="Older versions"
                content={
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 180 }}>
                    {olderVersions.map((row) => (
                      <div
                        key={row.id}
                        aria-disabled={row.archived || undefined}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 12,
                          color: row.archived ? "#9CA3AF" : undefined,
                        }}
                      >
                        <span>{`v${row.version}`}</span>
                        {row.archived ? (
                          <Typography.Text type="secondary">Archived</Typography.Text>
                        ) : (
                          <Popconfirm
                            title={`Archive v${row.version}`}
                            description="After archive, this version stays in the list as read-only and cannot be selected to run. Existing runs can still be viewed, and archive cannot be undone."
                            okText="Archive"
                            cancelText="Cancel"
                            okButtonProps={{ danger: true }}
                            onConfirm={() => archiveVersion(row)}
                          >
                            <Button
                              type="link"
                              size="small"
                              danger
                              loading={archivingId === row.id}
                              style={{ paddingInline: 0 }}
                            >
                              Archive
                            </Button>
                          </Popconfirm>
                        )}
                      </div>
                    ))}
                  </div>
                }
              >
                <Button>Older versions</Button>
              </Popover>
            ) : null}
            <Button onClick={() => requestNavigate(`/tasks/${dagId}#settings`)}>Settings</Button>
            <Button loading={debugging} onClick={() => void debugRun()}>
              {chosenVersion ? `Debug v${chosenVersion.version}` : "Debug canvas"}
            </Button>
            <Button loading={drying} onClick={() => void dryRun()}>
              {chosenVersion ? `Dry-run v${chosenVersion.version}` : "Dry-run canvas"}
            </Button>
            <Button type="primary" loading={publishing} onClick={() => void publish()}>
              Publish version
            </Button>
          </div>
        }
      />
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
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 8, minHeight: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Typography.Text type="secondary" style={{ fontSize: 13, lineHeight: "20px" }}>
              Add
            </Typography.Text>
            {OPERATORS.map((operator) => (
              <Button key={operator} size="small" onClick={() => addOperator(operator)}>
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
                  hint={canvasHint}
                />
              </div>
            </div>
          </CanvasRunProvider>
        </div>
        <aside
          style={{
            width: 320,
            flex: "0 0 320px",
            background: "#FFFFFF",
            border: "1px solid #E5E7EB",
            borderRadius: 8,
            padding: 16,
            overflow: "auto",
            minHeight: 0,
          }}
        >
          {selected ? (
            <OperatorConfigForm
              key={selected.id}
              node={selected}
              nodes={nodes}
              onChange={updateSelected}
              onDisplayName={updateDisplayName}
              onDescription={updateDescription}
              onDelete={deleteSelected}
              onTryRun={selected.data.operator === "start" ? undefined : () => void tryRunNode()}
              trying={trying}
              tryHint={tryHint}
            />
          ) : (
            <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
              Select a node to edit its configuration. Add an operator from the row above the canvas.
            </Typography.Paragraph>
          )}
        </aside>
      </div>
    </div>
  );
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
    return "Unsaved edits. Debug, dry-run, and try run use the current canvas, not a published version.";
  }
  if (version === null) {
    return "Nothing published yet. Debug and dry-run use the canvas. Publish before a formal run.";
  }
  return `Latest v${version}. Debug and dry-run follow the version menu. Settings and formal runs are on the task page.`;
}

function runsCurrentCanvas(dirty: boolean, versionChoice: VersionChoice): boolean {
  return dirty || versionChoice === CANVAS_VERSION;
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
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    if (body.detail === "empty graph" || body.detail === "empty graph cannot be published") {
      return "An empty graph cannot be published, debugged, or dry-run";
    }
    if (body.detail === "version is archived") return "This version is archived and cannot be selected";
    if (body.detail === "version not found") return "Version not found";
    if (body.detail === "start node cannot be try-run") return "The start node cannot be try-run";
    if (body.detail === "node not found") return "This node is not in the selected version";
    if (body.detail === "node is not an operator") return "This node is not an operator that can be try-run";
    return body.detail;
  }
  return `Request failed (${status})`;
}
