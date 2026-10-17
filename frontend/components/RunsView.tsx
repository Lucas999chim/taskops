"use client";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { apiFetch } from "@/lib/api";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Empty, Space, Table, Tag } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

type RunRow = {
  id: number;
  dag_id: number;
  dag_name: string;
  status: string;
  triggered_by: string | null;
  started_at: string | null;
  finished_at: string | null;
  scheduled?: boolean;
};

export function RunsView() {
  const router = useRouter();
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch(pagePath("/runs", page));
      const body: unknown = await response.json().catch(() => null);
      if (seq !== requestSeq.current) return;
      if (!response.ok) {
        setRuns([]);
        setTotal(0);
        setError(explain(body, response.status));
        return;
      }
      const parsed = parsePage(body, readRun);
      if (!parsed) {
        setRuns([]);
        setTotal(0);
        setError("Run list has an unexpected format");
        return;
      }
      const target = lastPage(parsed.meta.total, parsed.meta.limit);
      if (page > target) {
        setPage(target);
        return;
      }
      setRuns(parsed.items);
      setTotal(parsed.meta.total);
    } catch (cause: unknown) {
      if (seq !== requestSeq.current) return;
      setRuns([]);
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

  const columns: TableColumnsType<RunRow> = [
    {
      title: "Run",
      dataIndex: "id",
      render: (id: number) => (
        <Link href={`/runs/${id}`} style={{ color: "#2563EB" }}>
          {`Run ${id}`}
        </Link>
      ),
    },
    {
      title: "Task",
      dataIndex: "dag_name",
      render: (name: string, row) => (
        <Link href={`/tasks/${row.dag_id}`} style={{ color: "#2563EB" }}>
          {name}
        </Link>
      ),
    },
    {
      title: "Status",
      dataIndex: "status",
      render: (status: string, row) => (
        <Space size={8}>
          <StatusTag status={status} />
          {row.scheduled ? <Tag>Scheduled</Tag> : null}
        </Space>
      ),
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
    {
      title: "Actions",
      key: "actions",
      width: 80,
      render: (_value: unknown, row) => (
        <Link href={`/runs/${row.id}`} style={{ color: "#2563EB" }}>
          Open
        </Link>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Runs"
        description="Newest first. Open a row for the log and snapshot."
        extra={
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            Refresh
          </Button>
        }
      />
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="Could not load runs"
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
                  <EmptyHint
                    title={error ? "Runs could not be loaded" : "No formal runs yet"}
                    hint={
                      error
                        ? "Use Retry above to load the list again."
                        : "This list is formal runs only. Publish a task, then use Run on the task list. Scheduled runs are listed here too. Debug and dry runs stay on the task page."
                    }
                  />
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
    scheduled: row.scheduled === true,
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
  return `Request failed (${status})`;
}
