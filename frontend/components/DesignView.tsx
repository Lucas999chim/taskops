"use client";

import { apiFetch } from "@/lib/api";
import { useCallback, useEffect, useState } from "react";
import { addEdge, useEdgesState, useNodesState, type Connection, type Edge } from "@xyflow/react";
import { Alert, App, Breadcrumb, Button, Popconfirm, Select, Space, Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { DesignCanvas } from "@/components/DesignCanvas";
import { Forbidden } from "@/components/Forbidden";
import { OperatorConfigForm } from "@/components/OperatorConfigForm";
import { useSession } from "@/components/SessionGate";
import { canConfigure } from "@/lib/session";
import { OPERATORS, type OperatorConfig, type OperatorName } from "@/lib/dagDefinition";
import {
  definitionFromFlow,
  edgeId,
  flowFromDefinition,
  freshNode,
  nextNodeId,
  publishError,
  type OperatorFlowNode,
} from "@/lib/dagFlow";


const CANVAS_VERSION = "canvas";

type VersionChoice = number | typeof CANVAS_VERSION;

type VersionRow = {
  id: number;
  version: number;
  definition: unknown;
  archived?: boolean;
};

export function DesignView({ dagId }: { dagId: string }) {
  const { message } = App.useApp();
  const { me, ready } = useSession();
  const allowed = Boolean(me && canConfigure(me.role));
  const [taskName, setTaskName] = useState("");
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [version, setVersion] = useState<number | null>(null);
  const [versionChoice, setVersionChoice] = useState<VersionChoice>(CANVAS_VERSION);
  const [nodes, setNodes, onNodesChange] = useNodesState<OperatorFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [drying, setDrying] = useState(false);
  const [trying, setTrying] = useState(false);
  const [archivingId, setArchivingId] = useState<number | null>(null);
  const [fitToken, setFitToken] = useState(0);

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
      if (!versionResponse.ok || !Array.isArray(versionBody)) {
        setError(explain(versionBody, versionResponse.status));
        return;
      }
      if (taskBody && typeof taskBody === "object" && "name" in taskBody && typeof taskBody.name === "string") {
        setTaskName(taskBody.name);
      }
      const rows = (versionBody as VersionRow[]).filter(
        (row) => row && typeof row.id === "number" && row.archived !== true,
      );
      const latest = rows[0];
      const flow = flowFromDefinition(latest?.definition);
      setVersions(rows);
      setVersion(latest ? latest.version : null);
      setVersionChoice(latest ? latest.id : CANVAS_VERSION);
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
    setEdges((current) =>
      addEdge(
        {
          ...connection,
          id: edgeId(connection.source ?? "", connection.target ?? ""),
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

  function deleteSelected() {
    if (!selectedId) return;
    if (nodes.some((node) => node.id === selectedId && node.data.operator === "start")) return;
    const id = selectedId;
    setNodes((current) => current.filter((node) => node.id !== id));
    setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
    setSelectedId(null);
  }

  async function debugRun() {
    const onCanvas = versionChoice === CANVAS_VERSION;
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
        : { dag_version_id: versionChoice };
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
      message.success(runId === null ? "Debug started" : `Debug run ${runId} started`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setDebugging(false);
    }
  }

  async function dryRun() {
    const onCanvas = versionChoice === CANVAS_VERSION;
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
        : { dag_version_id: versionChoice };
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
      message.success(runId === null ? "Dry run started" : `Dry run ${runId} started`);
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
    const onCanvas = versionChoice === CANVAS_VERSION;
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
        : { node_id: node.id, dag_version_id: versionChoice };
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
      message.success(runId === null ? "Try run started" : `Try run ${runId} started`);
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
      if (!listed.ok || !Array.isArray(listedBody)) {
        message.error(explain(listedBody, listed.status));
        return;
      }
      const rows = (listedBody as VersionRow[]).filter(
        (item) => item && typeof item.id === "number" && item.archived !== true,
      );
      setVersions(rows);
      setVersion(rows[0] ? rows[0].version : null);
      setVersionChoice((choice) => {
        if (choice === CANVAS_VERSION) return choice;
        if (rows.some((item) => item.id === choice)) return choice;
        return rows[0] ? rows[0].id : CANVAS_VERSION;
      });
      message.success(`Archived v${row.version}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setArchivingId(null);
    }
  }

  async function publish() {
    const problem = publishError(nodes, edges);
    if (problem) {
      message.error(problem);
      return;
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
        return;
      }
      const published =
        body && typeof body === "object" && "version" in body && typeof body.version === "number"
          ? body.version
          : null;
      message.success(published === null ? "Version published" : `Published version v${published}`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setPublishing(false);
    }
  }

  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const workCount = nodes.filter((node) => node.data.operator !== "start").length;
  const chosenVersion =
    versionChoice === CANVAS_VERSION
      ? null
      : versions.find((row) => row.id === versionChoice) ?? null;
  const tryHint =
    chosenVersion === null
      ? "Runs only this operator, using the configuration on the current canvas. The result is stored on a debug run. The start node cannot be try-run."
      : `Runs only this operator, using the configuration in v${chosenVersion.version}. The result is stored on a debug run. The start node cannot be try-run.`;
  const protectedIds = new Set(
    nodes.filter((node) => node.data.operator === "start").map((node) => node.id),
  );
  const latestVersionNumber = versions.reduce((max, row) => Math.max(max, row.version), 0);
  const versionColumns: TableColumnsType<VersionRow> = [
    {
      title: "Version",
      dataIndex: "version",
      render: (value: number) => `v${value}`,
    },
    {
      title: "Actions",
      key: "actions",
      render: (_value: unknown, row) =>
        row.version < latestVersionNumber ? (
          <Popconfirm
            title={`Archive v${row.version}`}
            description="After archive, this version cannot be selected. Existing runs can still be viewed, and archive cannot be undone."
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
        ) : (
          <Typography.Text type="secondary">Latest</Typography.Text>
        ),
    },
  ];

  if (ready && !allowed) return <Forbidden />;

  return (
    <>
      <Breadcrumb
        style={{ marginBottom: 12 }}
        items={[
          { title: <Link href="/tasks">Tasks</Link> },
          ...(taskName
            ? [{ title: <Link href={`/tasks/${dagId}`}>{taskName}</Link> }]
            : []),
          { title: "Design" },
        ]}
      />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 12,
        }}
      >
        <div>
          <Typography.Title
            level={4}
            style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
          >
            {taskName || "Design"}
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            {version === null
              ? "No version has been published yet. You can debug or dry-run the current canvas."
              : `Latest version v${version}. Publishing adds a version and does not rewrite existing versions. Older versions can be archived.`}
          </Typography.Paragraph>
        </div>
        <Space wrap>
          <Select<VersionChoice>
            style={{ width: 148 }}
            value={versionChoice}
            onChange={setVersionChoice}
            options={[
              ...versions.map((row) => ({ value: row.id, label: `v${row.version}` })),
              { value: CANVAS_VERSION, label: "Current canvas" },
            ]}
          />
          <Button loading={debugging} onClick={() => void debugRun()}>
            {chosenVersion ? `Debug v${chosenVersion.version}` : "Debug canvas"}
          </Button>
          <Button loading={drying} onClick={() => void dryRun()}>
            {chosenVersion ? `Dry-run v${chosenVersion.version}` : "Dry-run canvas"}
          </Button>
          <Button type="primary" loading={publishing} onClick={() => void publish()}>
            Publish version
          </Button>
        </Space>
      </div>
      <Space style={{ marginBottom: 12 }} wrap>
        {OPERATORS.map((operator) => (
          <Button key={operator} onClick={() => addOperator(operator)}>
            {`Add ${operator}`}
          </Button>
        ))}
      </Space>
      {!loading && !error && workCount === 0 ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title="No operator nodes yet"
          description="Connect operators from the start node before debugging, dry-running, or publishing. The default is the latest unarchived version. To debug or dry-run unpublished changes, choose “Current canvas”. A dry run only checks the graph, configuration, and connections, and does not execute operators. A selected operator can be try-run on its own. The start node cannot be try-run."
        />
      ) : null}
      {versions.length > 0 ? (
        <div
          style={{
            background: "#FFFFFF",
            border: "1px solid #E5E7EB",
            borderRadius: 8,
            overflow: "hidden",
            marginBottom: 12,
          }}
        >
          <Table<VersionRow>
            size="small"
            rowKey="id"
            pagination={false}
            columns={versionColumns}
            dataSource={versions}
            title={() => <Typography.Text strong>Published versions</Typography.Text>}
          />
        </div>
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
      <div style={{ display: "flex", gap: 16, alignItems: "stretch" }}>
        <div className="design-canvas" style={{ flex: 1, opacity: loading ? 0.6 : 1 }}>
          <DesignCanvas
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
          />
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
            maxHeight: "calc(100vh - 280px)",
          }}
        >
          {selected ? (
            <OperatorConfigForm
              key={selected.id}
              node={selected}
              onChange={updateSelected}
              onDelete={deleteSelected}
              onTryRun={selected.data.operator === "start" ? undefined : () => void tryRunNode()}
              trying={trying}
              tryHint={tryHint}
            />
          ) : (
            <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
              Add an operator, drag nodes, and connect from the right side to the left side of the next node. Select a node to edit its config here.
            </Typography.Paragraph>
          )}
        </aside>
      </div>
    </>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    if (body.detail === "empty graph" || body.detail === "empty graph cannot be published") {
      return "An empty graph cannot be published, debugged, or dry-run";
    }
    if (body.detail === "task is unpublished") {
      return "This task is unpublished. You can only edit, debug, and dry-run it.";
    }
    if (body.detail === "version is archived") return "This version is archived and cannot be selected";
    if (body.detail === "version not found") return "Version not found";
    if (body.detail === "version is not published") return "This version is not published and cannot be run formally. You can debug or dry-run it.";
    if (body.detail === "start node cannot be try-run") return "The start node cannot be try-run";
    if (body.detail === "node not found") return "This node is not in the selected version";
    if (body.detail === "node is not an operator") return "This node is not an operator that can be try-run";
    return body.detail;
  }
  return `Request failed (${status})`;
}
