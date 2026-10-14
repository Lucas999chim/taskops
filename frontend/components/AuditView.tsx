"use client";

import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, Space, Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useState } from "react";


type AuditRow = {
  id: number;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  detail: unknown;
  created_at: string | null;
};

export function AuditView() {
  const { message, modal } = App.useApp();
  const { me } = useSession();
  const isAdmin = me?.role === "admin";
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [before, setBefore] = useState("");
  const [purging, setPurging] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/audits");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      const parsed = parseAudits(body);
      if (!parsed) {
        setRows([]);
        setError("审计列表格式不正确");
        return;
      }
      setRows(parsed);
    } catch (cause: unknown) {
      setRows([]);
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

  async function removeRow(id: number) {
    const response = await apiFetch(`/audits/${id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 204) {
      const body: unknown = await response.json().catch(() => null);
      message.error(explain(body, response.status));
      return;
    }
    message.success("已删除审计");
    await load();
  }

  async function purgeBefore() {
    const cutoff = before.length === 16 ? `${before}:00` : before;
    if (!cutoff) {
      message.error("请选择截止时间");
      return;
    }
    setPurging(true);
    try {
      const response = await apiFetch("/audits/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ before: cutoff }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const deleted =
        body && typeof body === "object" && "deleted" in body && typeof body.deleted === "number"
          ? body.deleted
          : 0;
      message.success(deleted === 0 ? "没有更早的审计" : `已清理 ${deleted} 条审计`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setPurging(false);
    }
  }

  function confirmPurge() {
    if (!before) {
      message.error("请选择截止时间");
      return;
    }
    modal.confirm({
      title: "清理此时间之前的审计？",
      content: "更早的记录会被删除，且不能恢复。业务写入仍然只追加。",
      okText: "清理",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: () => purgeBefore(),
    });
  }

  const columns: TableColumnsType<AuditRow> = [
    {
      title: "时间",
      dataIndex: "created_at",
      width: 180,
      render: (value: string | null) => formatTime(value),
    },
    { title: "操作者", dataIndex: "actor", width: 120 },
    { title: "动作", dataIndex: "action", width: 160 },
    {
      title: "对象",
      key: "resource",
      width: 140,
      render: (_value: unknown, row) =>
        row.resource_id ? `${row.resource_type} ${row.resource_id}` : row.resource_type,
    },
    {
      title: "详情",
      dataIndex: "detail",
      ellipsis: true,
      render: (detail: unknown) => formatDetail(detail),
    },
    ...(isAdmin
      ? [
          {
            title: "操作",
            key: "actions",
            width: 80,
            render: (_value: unknown, row: AuditRow) => (
              <Button
                type="link"
                danger
                size="small"
                style={{ paddingInline: 0 }}
                onClick={() =>
                  modal.confirm({
                    title: "删除这条审计？",
                    content: "删除后不能恢复。业务写入仍然只追加。",
                    okText: "删除",
                    cancelText: "取消",
                    okButtonProps: { danger: true },
                    onOk: () => removeRow(row.id),
                  })
                }
              >
                删除
              </Button>
            ),
          } satisfies TableColumnsType<AuditRow>[number],
        ]
      : []),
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
            审计
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            {isAdmin
              ? "业务写入只追加。管理员可以删除单条，或按截止时间清理更早的记录。新的在前。"
              : "只追加，当前角色不能删除。新的在前。"}
          </Typography.Paragraph>
        </div>
        <Space>
          {isAdmin ? (
            <>
              <Input
                type="datetime-local"
                value={before}
                onChange={(event) => setBefore(event.target.value)}
                style={{ width: 220 }}
                aria-label="截止时间"
              />
              <Button danger loading={purging} onClick={confirmPurge}>
                清理更早记录
              </Button>
            </>
          ) : null}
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
          title="审计列表加载失败"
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
        <Table<AuditRow>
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
                    <div style={{ color: "#111827", lineHeight: "22px" }}>还没有审计记录</div>
                    <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>
                      触发、执行和 Clear 会追加到这里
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

function parseAudits(body: unknown): AuditRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: AuditRow[] = [];
  for (const item of body) {
    const row = readAudit(item);
    if (!row) return null;
    rows.push(row);
  }
  rows.sort((left, right) => right.id - left.id);
  return rows;
}

function readAudit(item: unknown): AuditRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.actor !== "string" ||
    typeof row.action !== "string" ||
    typeof row.resource_type !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    actor: row.actor,
    action: row.action,
    resource_type: row.resource_type,
    resource_id: typeof row.resource_id === "string" ? row.resource_id : null,
    detail: "detail" in row ? row.detail : null,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
  };
}

function formatDetail(detail: unknown): string {
  if (detail == null) return "—";
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return "—";
  }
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
