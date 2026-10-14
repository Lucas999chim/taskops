"use client";

import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Breadcrumb, Button, Empty, Space, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";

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
};

type TaskBody = {
  id: number;
  name: string;
};

export function TaskHistoryView({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [task, setTask] = useState<TaskBody | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, runsResponse] = await Promise.all([
        fetch(`${apiBase}/dags/${taskId}`),
        fetch(`${apiBase}/dags/${taskId}/runs`),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const runsBody: unknown = await runsResponse.json().catch(() => null);
      if (!taskResponse.ok) {
        setTask(null);
        setRuns([]);
        setError(explain(taskBody, taskResponse.status));
        return;
      }
      if (!runsResponse.ok || !Array.isArray(runsBody)) {
        setTask(taskBody as TaskBody);
        setRuns([]);
        setError(explain(runsBody, runsResponse.status));
        return;
      }
      setTask(taskBody as TaskBody);
      setRuns(runsBody as RunRow[]);
    } catch (cause: unknown) {
      setTask(null);
      setRuns([]);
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
      render: (id: number) => (
        <Link href={`/runs/${id}`} style={{ color: "#2563EB" }}>
          {`运行 ${id}`}
        </Link>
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

  const taskName = task?.name ?? `任务 ${taskId}`;

  return (
    <>
      <Breadcrumb
        style={{ marginBottom: 12 }}
        items={[{ title: <Link href="/tasks">任务</Link> }, { title: taskName }]}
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
            {taskName}
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            运行历史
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
          dataSource={runs}
          loading={loading}
          pagination={false}
          onRow={(row) => ({
            onClick: (event) => {
              const target = event.target as HTMLElement;
              if (target.closest("a")) return;
              router.push(`/runs/${row.id}`);
            },
            style: { cursor: "pointer" },
          })}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <div>
                    <div style={{ color: "#111827", lineHeight: "22px" }}>还没有运行</div>
                    <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>
                      触发后会显示在这里
                    </div>
                  </div>
                }
              />
            ),
          }}
        />
      </div>
    </>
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
