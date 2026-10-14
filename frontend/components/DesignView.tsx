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
      setError(cause instanceof Error ? cause.message : "请求失败");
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
      message.warning("还没有算子节点，无法调试");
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
      message.success(runId === null ? "已开始调试" : `已开始调试运行 ${runId}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setDebugging(false);
    }
  }

  async function dryRun() {
    const onCanvas = versionChoice === CANVAS_VERSION;
    if (onCanvas && nodes.every((node) => node.data.operator === "start")) {
      message.warning("还没有算子节点，无法空跑");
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
      message.success(runId === null ? "已开始空跑" : `已开始空跑 ${runId}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setDrying(false);
    }
  }

  async function tryRunNode() {
    if (!selectedId) return;
    const node = nodes.find((item) => item.id === selectedId);
    if (!node || node.data.operator === "start") {
      message.warning("开始节点不能试运行");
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
      message.success(runId === null ? "已开始试运行" : `已开始试运行 ${runId}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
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
      message.success(`已封存 v${row.version}`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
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
      message.success(published === null ? "已发布版本" : `已发布版本 v${published}`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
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
      ? "只跑这一个算子，使用当前画布上的配置。结果记在调试运行里。开始节点不能试运行。"
      : `只跑这一个算子，使用 v${chosenVersion.version} 里的配置。结果记在调试运行里。开始节点不能试运行。`;
  const protectedIds = new Set(
    nodes.filter((node) => node.data.operator === "start").map((node) => node.id),
  );
  const latestVersionNumber = versions.reduce((max, row) => Math.max(max, row.version), 0);
  const versionColumns: TableColumnsType<VersionRow> = [
    {
      title: "版本",
      dataIndex: "version",
      render: (value: number) => `v${value}`,
    },
    {
      title: "操作",
      key: "actions",
      render: (_value: unknown, row) =>
        row.version < latestVersionNumber ? (
          <Popconfirm
            title={`封存 v${row.version}`}
            description="封存后不能再选用这个版本。已有运行仍可查看，且不能解除封存。"
            okText="封存"
            cancelText="取消"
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
              封存
            </Button>
          </Popconfirm>
        ) : (
          <Typography.Text type="secondary">最新</Typography.Text>
        ),
    },
  ];

  if (ready && !allowed) return <Forbidden />;

  return (
    <>
      <Breadcrumb
        style={{ marginBottom: 12 }}
        items={[
          { title: <Link href="/tasks">任务</Link> },
          ...(taskName
            ? [{ title: <Link href={`/tasks/${dagId}`}>{taskName}</Link> }]
            : []),
          { title: "设计" },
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
            {taskName || "设计"}
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            {version === null
              ? "尚未发布版本"
              : `最新版本 v${version}。发布会新增版本，不改写已有版本。较旧版本可以封存。`}
          </Typography.Paragraph>
        </div>
        <Space wrap>
          <Select<VersionChoice>
            style={{ width: 148 }}
            value={versionChoice}
            onChange={setVersionChoice}
            options={[
              ...versions.map((row) => ({ value: row.id, label: `v${row.version}` })),
              { value: CANVAS_VERSION, label: "当前画布" },
            ]}
          />
          <Button loading={debugging} onClick={() => void debugRun()}>
            {chosenVersion ? `调试 v${chosenVersion.version}` : "调试画布"}
          </Button>
          <Button loading={drying} onClick={() => void dryRun()}>
            {chosenVersion ? `空跑 v${chosenVersion.version}` : "空跑画布"}
          </Button>
          <Button type="primary" loading={publishing} onClick={() => void publish()}>
            发布版本
          </Button>
        </Space>
      </div>
      <Space style={{ marginBottom: 12 }} wrap>
        {OPERATORS.map((operator) => (
          <Button key={operator} onClick={() => addOperator(operator)}>
            {`添加 ${operator}`}
          </Button>
        ))}
      </Space>
      {!loading && !error && workCount === 0 ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title="还没有算子节点"
          description="从开始节点连出算子后再调试、空跑或发布。默认使用最新未归档版本；要跑尚未发布的修改，选「当前画布」。空跑只检查图、配置和连接，不执行算子。选中算子可以单独试运行，开始节点不能试运行。"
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
            title={() => <Typography.Text strong>已发布版本</Typography.Text>}
          />
        </div>
      ) : null}
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title="画布加载失败"
          description={error}
          action={
            <Button size="small" onClick={() => void load()}>
              重试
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
              添加算子，拖动节点，从右侧连到下一个节点的左侧。选中节点后在这里改 config。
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
      return "空图不能发布，也无法调试或空跑";
    }
    if (body.detail === "task is unpublished") {
      return "任务尚未发布，只能编辑和调试";
    }
    if (body.detail === "version is archived") return "该版本已归档，不能选用";
    if (body.detail === "version not found") return "找不到该版本";
    if (body.detail === "version is not published") return "该版本未发布，不能正式运行";
    if (body.detail === "start node cannot be try-run") return "开始节点不能试运行";
    if (body.detail === "node not found") return "所选版本里没有这个节点";
    if (body.detail === "node is not an operator") return "该节点不是可试运行的算子";
    return body.detail;
  }
  return `请求失败（${status}）`;
}
