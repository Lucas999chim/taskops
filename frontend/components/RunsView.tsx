"use client";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { StatusTag } from "@/components/StatusTag";
import { apiFetch } from "@/lib/api";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  formatInMacau,
  kindLabel,
  readDisplayKind,
  readListKind,
  type DisplayKind,
  type ListKind,
} from "@/lib/runDisplay";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, Button, Empty, Segmented, Space, Table, Tag } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

type RunRow = {
  id: number;
  dag_id: number;
  dag_name: string;
  status: string;
  kind: DisplayKind;
  version: number;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  scheduled?: boolean;
};

const KIND_OPTIONS: { label: string; value: ListKind }[] = [
  { label: "Runs", value: "formal" },
  { label: "Debug", value: "debug" },
  { label: "Dry run", value: "dry" },
];

const EMPTY_COPY: Record<ListKind, { title: string; hint: string }> = {
  formal: {
    title: "No runs yet",
    hint: "Publish a task, then use Run on the task list. Scheduled runs are listed here too.",
  },
  debug: {
    title: "No debug runs yet",
    hint: "Debug and try runs from Design show up here. Try is listed with Debug.",
  },
  dry: {
    title: "No dry runs yet",
    hint: "Dry runs from Design show up here. A dry run does not execute operators.",
  },
};

export function RunsView() {
  const router = useRouter();
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [kind, setKind] = useState<ListKind>("formal");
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
      const response = await apiFetch(pagePath(`/runs?kind=${kind}`, page));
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
  }, [page, kind]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const columns: TableColumnsType<RunRow> = [
    {
      title: "Run",
      key: "run",
      render: (_value: unknown, row: RunRow) => (
        <div>
          <Link href={`/runs/${row.id}`} style={{ color: "#2563EB" }}>
            {`Run ${row.id}`}
          </Link>
          <div style={{ marginTop: 4 }}>
            <Space size={8}>
              <StatusTag status={row.status} />
              {row.scheduled ? <Tag>Scheduled</Tag> : null}
              <KindBadge kind={row.kind} />
              <Tag>{`v${row.version}`}</Tag>
            </Space>
          </div>
          <div style={{ marginTop: 4, color: "#4B5563" }}>{formatInMacau(row.created_at)}</div>
        </div>
      ),
    },
    {
      title: "Task",
      dataIndex: "dag_name",
      render: (name: string, row) => (
        <Link href={`/tasks/${row.dag_id}?tab=runs`} style={{ color: "#2563EB" }}>
          {name}
        </Link>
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
      render: (value: string | null) => formatInMacau(value),
    },
    {
      title: "Finished",
      dataIndex: "finished_at",
      render: (value: string | null) => formatInMacau(value),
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
          <Space size={12}>
            <Segmented
              value={kind}
              options={KIND_OPTIONS}
              onChange={(value) => {
                const next = readListKind(value);
                if (next === null || next === kind) return;
                setKind(next);
                setPage(1);
              }}
            />
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              Refresh
            </Button>
          </Space>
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
                    title={error ? "Runs could not be loaded" : EMPTY_COPY[kind].title}
                    hint={error ? "Use Retry above to load the list again." : EMPTY_COPY[kind].hint}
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

function KindBadge({ kind }: { kind: DisplayKind }) {
  const label = kindLabel(kind);
  if (!label) return null;
  return <Tag>{label}</Tag>;
}

function readRun(item: unknown): RunRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.dag_id !== "number" ||
    typeof row.dag_name !== "string" ||
    typeof row.status !== "string" ||
    typeof row.version !== "number" ||
    !Number.isInteger(row.version)
  ) {
    return null;
  }
  const kind = readDisplayKind(row.kind);
  if (kind === null) return null;
  return {
    id: row.id,
    dag_id: row.dag_id,
    dag_name: row.dag_name,
    status: row.status,
    kind,
    version: row.version,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    scheduled: row.scheduled === true,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
  };
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
