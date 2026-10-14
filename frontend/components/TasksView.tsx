"use client";

import { apiFetch } from "@/lib/api";
import { useSession } from "@/components/SessionGate";
import { canConfigure, canTrigger } from "@/lib/session";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, Modal, Space, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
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
  const { me } = useSession();
  const allowTrigger = me ? canTrigger(me.role) : false;
  const allowConfigure = me ? canConfigure(me.role) : false;
  const [keyword, setKeyword] = useState("");
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [triggeringId, setTriggeringId] = useState<number | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/dags");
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

  async function triggerRun(taskId: number) {
    setTriggeringId(taskId);
    try {
      const response = await apiFetch(`/dags/${taskId}/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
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
      message.success(runId === null ? "已触发运行" : `已触发运行 ${runId}`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setTriggeringId(null);
    }
  }

  async function createTask() {
    if (creating) return;
    const name = createName.trim();
    if (!name) {
      message.error("请填写任务名称");
      return;
    }
    setCreating(true);
    try {
      const response = await apiFetch("/dags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const taskId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (taskId !== null) {
        const version = await apiFetch(`/dags/${taskId}/versions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ definition: { nodes: [], edges: [] } }),
        });
        if (!version.ok) {
          const versionBody: unknown = await version.json().catch(() => null);
          message.warning(`任务已创建，但还没有版本：${explain(versionBody, version.status)}`);
        } else {
          message.success("已创建任务");
        }
      } else {
        message.success("已创建任务");
      }
      setCreateOpen(false);
      setCreateName("");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setCreating(false);
    }
  }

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
          {allowTrigger ? (
            <Button
              type="link"
              size="small"
              style={{ paddingInline: 0 }}
              loading={triggeringId === row.id}
              onClick={() => void triggerRun(row.id)}
            >
              运行
            </Button>
          ) : null}
          <Link href={`/tasks/${row.id}`} style={{ color: "#2563EB" }}>
            运行历史
          </Link>
          {allowConfigure ? (
            <Link href={`/tasks/${row.id}/design`} style={{ color: "#2563EB" }}>
              编辑
            </Link>
          ) : null}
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
        {allowConfigure ? (
          <Button
            type="primary"
            onClick={() => {
              setCreateName("");
              setCreateOpen(true);
            }}
          >
            新建任务
          </Button>
        ) : null}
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
      <Modal
        title="新建任务"
        open={createOpen}
        okText="创建"
        cancelText="取消"
        confirmLoading={creating}
        onCancel={() => {
          if (!creating) setCreateOpen(false);
        }}
        onOk={() => void createTask()}
      >
        <Input
          autoFocus
          placeholder="任务名称"
          maxLength={255}
          value={createName}
          onChange={(event) => setCreateName(event.target.value)}
          onPressEnter={() => void createTask()}
        />
      </Modal>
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
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `请求失败（${status}）`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown; holder?: { run_id?: unknown; status?: unknown } };
    const holder = record.holder;
    if (holder && typeof holder.run_id === "number") {
      const held = typeof holder.status === "string" ? `（${holder.status}）` : "";
      return `该任务已有运行 ${holder.run_id}${held}，这次触发已拒绝。`;
    }
    if (typeof record.message === "string") return record.message;
  }
  return `请求失败（${status}）`;
}
