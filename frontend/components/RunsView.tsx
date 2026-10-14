"use client";

import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Empty, Table, Tag, Typography } from "antd";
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
  dag_id: number;
  dag_name: string;
  status: string;
  triggered_by: string | null;
  started_at: string | null;
  finished_at: string | null;
};

export function RunsView() {
  const router = useRouter();
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`${apiBase}/runs`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setRuns([]);
        setError(explain(body, response.status));
        return;
      }
      const rows = parseRuns(body);
      if (!rows) {
        setRuns([]);
        setError("运行列表格式不正确");
        return;
      }
      setRuns(rows);
    } catch (cause: unknown) {
      setRuns([]);
      setError(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setLoading(false);
    }
  }, []);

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
      title: "任务",
      dataIndex: "dag_name",
      render: (name: string, row) => (
        <Link href={`/tasks/${row.dag_id}`} style={{ color: "#2563EB" }}>
          {name}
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

  return (
    <>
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
            运行
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            全部任务的运行，新的在前。
          </Typography.Paragraph>
        </div>
        <Button icon={<ReloadOutlined />} onClick={() => void load()}>
          刷新
        </Button>
      </div>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="运行列表加载失败"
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
                      从任务列表触发后会显示在这里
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

function parseRuns(body: unknown): RunRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: RunRow[] = [];
  for (const item of body) {
    const row = readRun(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function readRun(item: unknown): RunRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.dag_id !== "number" ||
    typeof row.dag_name !== "string" ||
    typeof row.status !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    dag_id: row.dag_id,
    dag_name: row.dag_name,
    status: row.status,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
  };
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
