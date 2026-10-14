"use client";

import { apiFetch } from "@/lib/api";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Breadcrumb, Button, Empty, Space, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";


const STATUS_COLOR: Record<string, string> = {
  queued: "default",
  running: "processing",
  success: "success",
  failed: "error",
  cancelled: "warning",
};

type RunRow = {
  id: number;
  status: string;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  try_node_id?: string | null;
  dry_run?: boolean;
};

type TaskBody = {
  id: number;
  name: string;
};

export function TaskHistoryView({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [task, setTask] = useState<TaskBody | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [debugRuns, setDebugRuns] = useState<RunRow[]>([]);
  const [dryRuns, setDryRuns] = useState<RunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, runsResponse, debugResponse, dryResponse] = await Promise.all([
        apiFetch(`/dags/${taskId}`),
        apiFetch(`/dags/${taskId}/runs`),
        apiFetch(`/dags/${taskId}/debug-runs`),
        apiFetch(`/dags/${taskId}/dry-runs`),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const runsBody: unknown = await runsResponse.json().catch(() => null);
      const debugBody: unknown = await debugResponse.json().catch(() => null);
      const dryBody: unknown = await dryResponse.json().catch(() => null);
      if (!taskResponse.ok) {
        setTask(null);
        setRuns([]);
        setDebugRuns([]);
        setDryRuns([]);
        setError(explain(taskBody, taskResponse.status));
        return;
      }
      if (!runsResponse.ok || !Array.isArray(runsBody)) {
        setTask(taskBody as TaskBody);
        setRuns([]);
        setDebugRuns([]);
        setDryRuns([]);
        setError(explain(runsBody, runsResponse.status));
        return;
      }
      if (!debugResponse.ok || !Array.isArray(debugBody)) {
        setTask(taskBody as TaskBody);
        setRuns(runsBody as RunRow[]);
        setDebugRuns([]);
        setDryRuns([]);
        setError(explain(debugBody, debugResponse.status));
        return;
      }
      if (!dryResponse.ok || !Array.isArray(dryBody)) {
        setTask(taskBody as TaskBody);
        setRuns(runsBody as RunRow[]);
        setDebugRuns(debugBody as RunRow[]);
        setDryRuns([]);
        setError(explain(dryBody, dryResponse.status));
        return;
      }
      setTask(taskBody as TaskBody);
      setRuns(runsBody as RunRow[]);
      setDebugRuns(debugBody as RunRow[]);
      setDryRuns(dryBody as RunRow[]);
    } catch (cause: unknown) {
      setTask(null);
      setRuns([]);
      setDebugRuns([]);
      setDryRuns([]);
      setError(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const columns: TableColumnsType<RunRow> = [
    {
      title: "运行",
      dataIndex: "id",
      render: (id: number, row) => (
        <Space size={8}>
          <Link href={`/runs/${id}`} style={{ color: "#2563EB" }}>
            {`运行 ${id}`}
          </Link>
          {row.dry_run ? <Tag>空跑</Tag> : null}
          {row.try_node_id ? <Tag>{`试运行 ${row.try_node_id}`}</Tag> : null}
        </Space>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      render: (status: string) => <Tag color={STATUS_COLOR[status] ?? "default"}>{status}</Tag>,
    },
    {
      title: "触发人",
      dataIndex: "triggered_by",
      render: (value: string | null) => value ?? "—",
    },
    {
      title: "开始",
      dataIndex: "started_at",
      render: (value: string | null) => formatTime(value),
    },
    {
      title: "结束",
      dataIndex: "finished_at",
      render: (value: string | null) => formatTime(value),
    },
  ];

  const taskName = task?.name ?? "";

  return (
    <>
      <Breadcrumb
        style={{ marginBottom: 12 }}
        items={[
          { title: <Link href="/tasks">任务</Link> },
          ...(taskName ? [{ title: taskName }] : []),
        ]}
      />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <div>
          <Typography.Title
            level={4}
            style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
          >
            {taskName || "运行历史"}
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            正式运行、调试运行和空跑分开列出
          </Typography.Paragraph>
        </div>
        <Space>
          <Link href={`/tasks/${taskId}/design`} style={{ color: "#2563EB" }}>
            编辑
          </Link>
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            刷新
          </Button>
        </Space>
      </div>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="运行历史加载失败"
          description={error}
          action={
            <Button size="small" onClick={() => void load()}>
              重试
            </Button>
          }
        />
      ) : null}
      <RunTable
        title="正式运行"
        rows={runs}
        loading={loading}
        emptyTitle="还没有正式运行"
        emptyHint="发布后触发的运行会显示在这里"
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
      />
      <div style={{ height: 16 }} />
      <RunTable
        title="调试运行"
        rows={debugRuns}
        loading={loading}
        emptyTitle="还没有调试运行"
        emptyHint="在设计页调试或试运行后会显示在这里，不会进入正式运行"
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
      />
      <div style={{ height: 16 }} />
      <RunTable
        title="空跑"
        rows={dryRuns}
        loading={loading}
        emptyTitle="还没有空跑"
        emptyHint="在设计页空跑后会显示在这里。空跑不执行算子，失败原因写在运行日志里。"
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
      />
    </>
  );
}

function RunTable({
  title,
  rows,
  loading,
  emptyTitle,
  emptyHint,
  onOpen,
  columns,
}: {
  title: string;
  rows: RunRow[];
  loading: boolean;
  emptyTitle: string;
  emptyHint: string;
  onOpen: (id: number) => void;
  columns: TableColumnsType<RunRow>;
}) {
  return (
    <div>
      <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16 }}>
        {title}
      </Typography.Title>
      <div
        style={{
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <Table<RunRow>
          size="middle"
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          pagination={false}
          onRow={(row) => ({
            onClick: (event) => {
              const target = event.target as HTMLElement;
              if (target.closest("a")) return;
              onOpen(row.id);
            },
            style: { cursor: "pointer" },
          })}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <div>
                    <div style={{ color: "#111827", lineHeight: "22px" }}>{emptyTitle}</div>
                    <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>
                      {emptyHint}
                    </div>
                  </div>
                }
              />
            ),
          }}
        />
      </div>
    </div>
  );
}

function formatTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `请求失败（${status}）`;
}
