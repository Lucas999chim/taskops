"use client";

import { ListPager } from "@/components/ListPager";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, Space, Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";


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
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [before, setBefore] = useState("");
  const [purging, setPurging] = useState(false);
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch(pagePath("/audits", page));
      const body: unknown = await response.json().catch(() => null);
      if (seq !== requestSeq.current) return;
      if (!response.ok) {
        setRows([]);
        setTotal(0);
        setError(explain(body, response.status));
        return;
      }
      const parsed = parsePage(body, readAudit);
      if (!parsed) {
        setRows([]);
        setTotal(0);
        setError("Audit list has an unexpected format");
        return;
      }
      const target = lastPage(parsed.meta.total, parsed.meta.limit);
      if (page > target) {
        setPage(target);
        return;
      }
      setRows(parsed.items);
      setTotal(parsed.meta.total);
    } catch (cause: unknown) {
      if (seq !== requestSeq.current) return;
      setRows([]);
      setTotal(0);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [page]);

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
    message.success("Audit entry deleted");
    await load();
  }

  async function purgeBefore() {
    const cutoff = before.length === 16 ? `${before}:00` : before;
    if (!cutoff) {
      message.error("Choose a cutoff time");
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
      message.success(deleted === 0 ? "No earlier audit entries" : `Purged ${deleted} audit entries`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setPurging(false);
    }
  }

  function confirmPurge() {
    if (!before) {
      message.error("Choose a cutoff time");
      return;
    }
    modal.confirm({
      title: "Purge audit entries before this time?",
      content: "Earlier records will be deleted and cannot be restored. Business writes remain append-only.",
      okText: "Purge",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => purgeBefore(),
    });
  }

  const columns: TableColumnsType<AuditRow> = [
    {
      title: "Time",
      dataIndex: "created_at",
      width: 180,
      render: (value: string | null) => formatTime(value),
    },
    { title: "Actor", dataIndex: "actor", width: 120 },
    { title: "Action", dataIndex: "action", width: 160 },
    {
      title: "Resource",
      key: "resource",
      width: 140,
      render: (_value: unknown, row) =>
        row.resource_id ? `${row.resource_type} ${row.resource_id}` : row.resource_type,
    },
    {
      title: "Detail",
      dataIndex: "detail",
      ellipsis: true,
      render: (detail: unknown) => formatDetail(detail),
    },
    ...(isAdmin
      ? [
          {
            title: "Actions",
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
                    title: "Delete this audit entry?",
                    content: "This cannot be undone. Business writes remain append-only.",
                    okText: "Delete",
                    cancelText: "Cancel",
                    okButtonProps: { danger: true },
                    onOk: () => removeRow(row.id),
                  })
                }
              >
                Delete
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
            Audit
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
            {isAdmin
              ? "Business writes are append-only. Admins can delete one entry, or purge earlier entries by cutoff time. Newest first."
              : "Append-only. This role cannot delete entries. Newest first."}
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
                aria-label="Cutoff time"
              />
              <Button danger loading={purging} onClick={confirmPurge}>
                Purge earlier entries
              </Button>
            </>
          ) : null}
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
          title="Could not load the audit list"
          description={error}
          action={
            <Button size="small" onClick={() => void load()}>
              Retry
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
                    <div style={{ color: "#111827", lineHeight: "22px" }}>No audit entries yet</div>
                    <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>
                      Triggers, execution, and Clear append entries here
                    </div>
                  </div>
                }
              />
            ),
          }}
        />
        <ListPager page={page} total={total} disabled={loading} onChange={setPage} />
      </div>
    </>
  );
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
  return `Request failed (${status})`;
}
