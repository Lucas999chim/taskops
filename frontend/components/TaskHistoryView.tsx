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
      setError(cause instanceof Error ? cause.message : "Request failed");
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
      title: "Run",
      dataIndex: "id",
      render: (id: number, row) => (
        <Space size={8}>
          <Link href={`/runs/${id}`} style={{ color: "#2563EB" }}>
            {`Run ${id}`}
          </Link>
          {row.dry_run ? <Tag>Dry run</Tag> : null}
          {row.try_node_id ? <Tag>{`Try run ${row.try_node_id}`}</Tag> : null}
        </Space>
      ),
    },
    {
      title: "Status",
      dataIndex: "status",
      render: (status: string) => <Tag color={STATUS_COLOR[status] ?? "default"}>{status}</Tag>,
    },
    {
      title: "Triggered by",
      dataIndex: "triggered_by",
      render: (value: string | null) => value ?? "—",
    },
    {
      title: "Started",
      dataIndex: "started_at",
      render: (value: string | null) => formatTime(value),
    },
    {
      title: "Finished",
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
          { title: <Link href="/tasks">Tasks</Link> },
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
            {taskName || "Run history"}
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            Formal runs, debug runs, and dry runs are listed separately
          </Typography.Paragraph>
        </div>
        <Space>
          <Link href={`/tasks/${taskId}/design`} style={{ color: "#2563EB" }}>
            Edit
          </Link>
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            Refresh
          </Button>
        </Space>
      </div>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="Could not load run history"
          description={error}
          action={
            <Button size="small" onClick={() => void load()}>
              Retry
            </Button>
          }
        />
      ) : null}
      <RunTable
        title="Formal runs"
        rows={runs}
        loading={loading}
        emptyTitle="No formal runs yet"
        emptyHint="Runs triggered after publish show up here"
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
      />
      <div style={{ height: 16 }} />
      <RunTable
        title="Debug runs"
        rows={debugRuns}
        loading={loading}
        emptyTitle="No debug runs yet"
        emptyHint="Debug and try-runs from the design page show up here and do not become formal runs"
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
      />
      <div style={{ height: 16 }} />
      <RunTable
        title="Dry runs"
        rows={dryRuns}
        loading={loading}
        emptyTitle="No dry runs yet"
        emptyHint="Dry runs from the design page show up here. A dry run does not execute operators. Failure reasons are in the run log."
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
  return `Request failed (${status})`;
}
