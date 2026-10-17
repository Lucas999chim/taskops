"use client";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { ScheduleSettings } from "@/components/ScheduleSettings";
import { StatusTag } from "@/components/StatusTag";
import { useTriggerRun } from "@/components/TriggerRunModal";
import { apiFetch } from "@/lib/api";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import { useSession } from "@/components/SessionGate";
import { canConfigure, canTrigger } from "@/lib/session";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Breadcrumb, Button, Empty, Input, InputNumber, Space, Table, Tag, Tooltip, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

type RunRow = {
  id: number;
  status: string;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  try_node_id?: string | null;
  dry_run?: boolean;
  scheduled?: boolean;
};

type TaskBody = {
  id: number;
  name: string;
  concurrency: number;
  published?: boolean;
};

export function TaskHistoryView({ taskId }: { taskId: string }) {
  const { message } = App.useApp();
  const { me } = useSession();
  const allowConfigure = me ? canConfigure(me.role) : false;
  const allowTrigger = me ? canTrigger(me.role) : false;
  const router = useRouter();
  const [task, setTask] = useState<TaskBody | null>(null);
  const [name, setName] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [concurrency, setConcurrency] = useState(1);
  const [savingConcurrency, setSavingConcurrency] = useState(false);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [debugRuns, setDebugRuns] = useState<RunRow[]>([]);
  const [dryRuns, setDryRuns] = useState<RunRow[]>([]);
  const [formalPage, setFormalPage] = useState(1);
  const [debugPage, setDebugPage] = useState(1);
  const [dryPage, setDryPage] = useState(1);
  const [formalTotal, setFormalTotal] = useState(0);
  const [debugTotal, setDebugTotal] = useState(0);
  const [dryTotal, setDryTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setError(null);
    try {
      const [taskResponse, runsResponse, debugResponse, dryResponse] = await Promise.all([
        apiFetch(`/dags/${taskId}`),
        apiFetch(pagePath(`/dags/${taskId}/runs`, formalPage)),
        apiFetch(pagePath(`/dags/${taskId}/debug-runs`, debugPage)),
        apiFetch(pagePath(`/dags/${taskId}/dry-runs`, dryPage)),
      ]);
      const taskBody: unknown = await taskResponse.json().catch(() => null);
      const runsBody: unknown = await runsResponse.json().catch(() => null);
      const debugBody: unknown = await debugResponse.json().catch(() => null);
      const dryBody: unknown = await dryResponse.json().catch(() => null);
      if (seq !== requestSeq.current) return;
      if (!taskResponse.ok) {
        setTask(null);
        clearHistory();
        setError(explain(taskBody, taskResponse.status));
        return;
      }
      const formal = runsResponse.ok ? parsePage(runsBody, readHistoryRun) : null;
      const debug = debugResponse.ok ? parsePage(debugBody, readHistoryRun) : null;
      const dry = dryResponse.ok ? parsePage(dryBody, readHistoryRun) : null;
      if (!formal) {
        setTask(taskBody as TaskBody);
        clearHistory();
        setError(runsResponse.ok ? "Run history has an unexpected format" : explain(runsBody, runsResponse.status));
        return;
      }
      if (!debug) {
        setTask(taskBody as TaskBody);
        clearHistory();
        setError(debugResponse.ok ? "Run history has an unexpected format" : explain(debugBody, debugResponse.status));
        return;
      }
      if (!dry) {
        setTask(taskBody as TaskBody);
        clearHistory();
        setError(dryResponse.ok ? "Run history has an unexpected format" : explain(dryBody, dryResponse.status));
        return;
      }
      const formalTarget = lastPage(formal.meta.total, formal.meta.limit);
      const debugTarget = lastPage(debug.meta.total, debug.meta.limit);
      const dryTarget = lastPage(dry.meta.total, dry.meta.limit);
      if (formalPage > formalTarget || debugPage > debugTarget || dryPage > dryTarget) {
        if (formalPage > formalTarget) setFormalPage(formalTarget);
        if (debugPage > debugTarget) setDebugPage(debugTarget);
        if (dryPage > dryTarget) setDryPage(dryTarget);
        return;
      }
      const loaded = taskBody as TaskBody;
      setTask(loaded);
      if (typeof loaded.name === "string") {
        setName(loaded.name);
      }
      if (typeof loaded.concurrency === "number") {
        setConcurrency(loaded.concurrency);
      }
      setRuns(formal.items);
      setDebugRuns(debug.items);
      setDryRuns(dry.items);
      setFormalTotal(formal.meta.total);
      setDebugTotal(debug.meta.total);
      setDryTotal(dry.meta.total);
    } catch (cause: unknown) {
      if (seq !== requestSeq.current) return;
      setTask(null);
      clearHistory();
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }

    function clearHistory() {
      setRuns([]);
      setDebugRuns([]);
      setDryRuns([]);
      setFormalTotal(0);
      setDebugTotal(0);
      setDryTotal(0);
    }
  }, [taskId, formalPage, debugPage, dryPage]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const numericTaskId = Number(taskId);
  const { openRun, triggeringId, modal: triggerModal } = useTriggerRun(async () => {
    if (formalPage !== 1) {
      setFormalPage(1);
      return;
    }
    await load();
  });

  useEffect(() => {
    if (loading || !task) return;
    if (window.location.hash !== "#settings") return;
    document.getElementById("settings")?.scrollIntoView();
  }, [loading, task]);

  async function saveName() {
    if (savingName || !task) return;
    const next = name.trim();
    if (!next) {
      message.error("Enter a task name");
      return;
    }
    setSavingName(true);
    try {
      const response = await apiFetch(`/dags/${taskId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: next, concurrency: task.concurrency }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const saved = body as TaskBody;
      const savedName = typeof saved.name === "string" ? saved.name : next;
      setName(savedName);
      setTask((current) => (current ? { ...current, name: savedName } : current));
      message.success("Name saved");
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingName(false);
    }
  }

  async function saveConcurrency() {
    if (savingConcurrency) return;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      message.error("Concurrency must be an integer of at least 1");
      return;
    }
    setSavingConcurrency(true);
    try {
      const response = await apiFetch(`/dags/${taskId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ concurrency }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const saved = body as TaskBody;
      setTask((current) =>
        current ? { ...current, concurrency: saved.concurrency ?? concurrency } : current,
      );
      message.success("Concurrency saved");
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingConcurrency(false);
    }
  }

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
          {row.scheduled ? <Tag>Scheduled</Tag> : null}
          {row.try_node_id ? <Tag>{`Try run ${row.try_node_id}`}</Tag> : null}
        </Space>
      ),
    },
    {
      title: "Status",
      dataIndex: "status",
      render: (status: string) => <StatusTag status={status} />,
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
        style={{ marginBottom: 8 }}
        items={[
          { title: <Link href="/tasks">Tasks</Link> },
          ...(taskName ? [{ title: taskName }] : []),
        ]}
      />
      <PageHeader
        title={taskName || "Task"}
        tags={task ? <Tag>{task.published ? "Published" : "Unpublished"}</Tag> : null}
        description={
          error && !task
            ? "Run history and settings could not be loaded."
            : loading && !task
              ? "Loading run history and settings."
              : allowTrigger
                ? "Run queues a published version. History is below. Name and concurrency are in Settings. After publish, the schedule is there too."
                : "Run history is below. Name and concurrency are in Settings. After publish, the schedule is there too."
        }
        extra={
          <Space size={12}>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              Refresh
            </Button>
            {allowTrigger ? (
              <Tooltip
                title={
                  task && task.published !== true
                    ? "Not published yet. You can only edit, debug, and dry-run it."
                    : undefined
                }
              >
                <span>
                  <Button
                    type={allowConfigure ? "default" : "primary"}
                    disabled={!task || task.published !== true || !Number.isInteger(numericTaskId)}
                    loading={triggeringId === numericTaskId}
                    onClick={() => void openRun(numericTaskId)}
                  >
                    Run
                  </Button>
                </span>
              </Tooltip>
            ) : null}
            {allowConfigure ? (
              <Button type="primary" onClick={() => router.push(`/tasks/${taskId}/design`)}>
                Design
              </Button>
            ) : null}
          </Space>
        }
      />
      {task && task.published === false ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          title="Not published yet"
          description={
            allowConfigure
              ? "Open Design to publish a version. You can still edit, debug, and dry-run. Formal runs and the schedule stay unavailable until then."
              : "This task is not published, so formal runs and the schedule are unavailable."
          }
        />
      ) : null}
      {task ? (
        <section id="settings" style={{ marginBottom: 16 }}>
          <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16 }}>
            Settings
          </Typography.Title>
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E5E7EB",
              borderRadius: 8,
              padding: 20,
            }}
          >
            <div style={{ marginBottom: 4, color: "#374151" }}>Name</div>
            {allowConfigure ? (
              <Space size={8}>
                <Input
                  maxLength={255}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  aria-label="Task name"
                  style={{ width: 280 }}
                />
                <Button
                  loading={savingName}
                  disabled={name.trim() === task.name}
                  onClick={() => void saveName()}
                >
                  Save name
                </Button>
              </Space>
            ) : (
              <div style={{ lineHeight: "22px" }}>{task.name}</div>
            )}
            <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4, marginBottom: 16 }}>
              Task names are unique. A name already in use is refused.
            </div>
            <div style={{ marginBottom: 4, color: "#374151" }}>Concurrency</div>
            {allowConfigure ? (
              <Space size={8}>
                <InputNumber
                  min={1}
                  precision={0}
                  value={concurrency}
                  onChange={(value) => setConcurrency(typeof value === "number" ? value : 1)}
                  aria-label="Concurrency"
                />
                <Button
                  loading={savingConcurrency}
                  disabled={concurrency === task.concurrency}
                  onClick={() => void saveConcurrency()}
                >
                  Save concurrency
                </Button>
              </Space>
            ) : (
              <div style={{ lineHeight: "22px" }}>{task.concurrency}</div>
            )}
            <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>
              Maximum simultaneous formal runs. Debug, try-run, and dry-run do not count.
            </div>
            <div style={{ color: "#6B7280", fontSize: 12, marginTop: 8 }}>
              {task.published
                ? "Schedule is in the next section. It runs the latest published version."
                : "Publish a version from Design before the schedule is available."}
            </div>
          </div>
        </section>
      ) : null}
      {task?.published ? (
        <ScheduleSettings taskId={taskId} published allowConfigure={allowConfigure} />
      ) : null}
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
        emptyTitle={error ? "Formal runs could not be loaded" : "No formal runs yet"}
        emptyHint={
          error
            ? "Use Retry above to load them again."
            : task?.published && allowTrigger
              ? "Use Run above to queue a published version."
              : "Runs triggered after publish show up here."
        }
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
        page={formalPage}
        total={formalTotal}
        onPageChange={setFormalPage}
      />
      <div style={{ height: 16 }} />
      <RunTable
        title="Debug runs"
        rows={debugRuns}
        loading={loading}
        emptyTitle={error ? "Debug runs could not be loaded" : "No debug runs yet"}
        emptyHint={
          error
            ? "Use Retry above to load them again."
            : "Debug and try-runs from Design show up here and do not become formal runs."
        }
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
        page={debugPage}
        total={debugTotal}
        onPageChange={setDebugPage}
      />
      <div style={{ height: 16 }} />
      <RunTable
        title="Dry runs"
        rows={dryRuns}
        loading={loading}
        emptyTitle={error ? "Dry runs could not be loaded" : "No dry runs yet"}
        emptyHint={
          error
            ? "Use Retry above to load them again."
            : "Dry runs from Design show up here. A dry run does not execute operators. Failure reasons are in the run log."
        }
        onOpen={(id) => router.push(`/runs/${id}`)}
        columns={columns}
        page={dryPage}
        total={dryTotal}
        onPageChange={setDryPage}
      />
      {triggerModal}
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
  page,
  total,
  onPageChange,
}: {
  title: string;
  rows: RunRow[];
  loading: boolean;
  emptyTitle: string;
  emptyHint: string;
  onOpen: (id: number) => void;
  columns: TableColumnsType<RunRow>;
  page: number;
  total: number;
  onPageChange: (page: number) => void;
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
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<EmptyHint title={emptyTitle} hint={emptyHint} />} />
            ),
          }}
        />
        <ListPager page={page} total={total} disabled={loading} onChange={onPageChange} />
      </div>
    </div>
  );
}

function readHistoryRun(item: unknown): RunRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.status !== "string") return null;
  return {
    id: row.id,
    status: row.status,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
    try_node_id: typeof row.try_node_id === "string" ? row.try_node_id : null,
    dry_run: row.dry_run === true,
    scheduled: row.scheduled === true,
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
    if (body.detail === "dag name already exists") return "A task with this name already exists";
    return body.detail;
  }
  return `Request failed (${status})`;
}
