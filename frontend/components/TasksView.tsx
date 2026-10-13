"use client";

import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, Space, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";

const STATUS_COLOR: Record<string, string> = {
  queued: "default",
  running: "processing",
  success: "success",
  failed: "error",
  cancelled: "warning",
};

type RunSummary = {
  id: number;
  status: string;
  created_at: string | null;
};

type TaskRow = {
  id: number;
  name: string;
  updated_at: string | null;
  latest_run: RunSummary | null;
};

export function TasksView() {
  const { message } = App.useApp();
  const [keyword, setKeyword] = useState("");
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`${apiBase}/dags`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setTasks([]);
        setError(explain(body, response.status));
        return;
      }
      if (!Array.isArray(body)) {
        setTasks([]);
        setError("任务列表格式不正确");
        return;
      }
      setTasks(body as TaskRow[]);
    } catch (cause: unknown) {
      setTasks([]);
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

  const needle = keyword.trim().toLowerCase();
  const rows = needle
    ? tasks.filter((task) => task.name.toLowerCase().includes(needle) || String(task.id).includes(needle))
    : tasks;

  const columns: TableColumnsType<TaskRow> = [
    {
      title: "名称",
      dataIndex: "name",
      render: (name: string, row) => (
        <div>
          <Link href={`/tasks/${row.id}`} style={{ color: "#2563EB", lineHeight: "22px" }}>
            {name}
          </Link>
          <div style={{ color: "#9CA3AF", fontSize: 12, lineHeight: "20px" }}>{row.id}</div>
        </div>
      ),
    },
    {
      title: "状态",
      dataIndex: "latest_run",
      render: (latest: RunSummary | null) =>
        latest ? <Tag color={STATUS_COLOR[latest.status] ?? "default"}>{latest.status}</Tag> : "—",
    },
    {
      title: "最近运行",
      dataIndex: "latest_run",
      render: (latest: RunSummary | null) =>
        latest ? <Link href={`/runs/${latest.id}`}>{`运行 ${latest.id}`}</Link> : "—",
    },
    {
      title: "更新时间",
      dataIndex: "updated_at",
      render: (value: string | null) => formatTime(value),
    },
    {
      title: "操作",
      key: "actions",
      render: (_value: unknown, row) => (
        <Space size={12}>
          <Link href={`/tasks/${row.id}`} style={{ color: "#2563EB" }}>
            运行历史
          </Link>
          <Button type="link" size="small" disabled style={{ paddingInline: 0 }}>
            编辑
          </Button>
        </Space>
      ),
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
        <Typography.Title
          level={4}
          style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
        >
          任务
        </Typography.Title>
        <Button type="primary" onClick={() => message.info("即将支持")}>
          新建任务
        </Button>
      </div>
      <Space style={{ marginBottom: 16 }} size={12}>
        <Input.Search
          allowClear
          placeholder="搜索任务"
          style={{ width: 280 }}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Button icon={<ReloadOutlined />} onClick={() => void load()}>
          刷新
        </Button>
      </Space>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="任务列表加载失败"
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
        <Table<TaskRow>
          size="middle"
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <div>
                    <div style={{ color: "#111827", lineHeight: "22px" }}>
                      {needle ? "没有匹配的任务" : "还没有任务"}
                    </div>
                    <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>
                      创建后可在此查看与触发运行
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
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `请求失败（${status}）`;
}
