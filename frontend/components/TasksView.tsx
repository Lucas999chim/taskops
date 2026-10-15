"use client";

import { EmptyHint } from "@/components/EmptyHint";
import { FollowUp } from "@/components/FollowUp";
import { PageHeader } from "@/components/PageHeader";
import { formatScheduleTime } from "@/components/ScheduleSettings";
import { useSession } from "@/components/SessionGate";
import { StatusTag } from "@/components/StatusTag";
import { apiFetch } from "@/lib/api";
import { canConfigure, canTrigger } from "@/lib/session";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, InputNumber, Modal, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

type RunSummary = {
  id: number;
  status: string;
  created_at: string | null;
};

type VersionOption = {
  id: number;
  version: number;
  archived?: boolean;
};

type TaskRow = {
  id: number;
  name: string;
  concurrency: number;
  published: boolean;
  schedule_enabled?: boolean;
  schedule_timezone?: string | null;
  schedule_next_run_at?: string | null;
  updated_at: string | null;
  latest_run: RunSummary | null;
};

export function TasksView() {
  const { message } = App.useApp();
  const router = useRouter();
  const { me } = useSession();
  const allowTrigger = me ? canTrigger(me.role) : false;
  const allowConfigure = me ? canConfigure(me.role) : false;
  const [keyword, setKeyword] = useState("");
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [triggeringId, setTriggeringId] = useState<number | null>(null);
  const [runTaskId, setRunTaskId] = useState<number | null>(null);
  const [versionOptions, setVersionOptions] = useState<VersionOption[]>([]);
  const [chosenVersionId, setChosenVersionId] = useState<number | null>(null);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createConcurrency, setCreateConcurrency] = useState(1);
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
        setError("Task list has an unexpected format");
        return;
      }
      setTasks(body as TaskRow[]);
    } catch (cause: unknown) {
      setTasks([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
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

  async function openRun(taskId: number) {
    setRunTaskId(taskId);
    setVersionOptions([]);
    setChosenVersionId(null);
    setVersionsLoading(true);
    try {
      const response = await apiFetch(`/dags/${taskId}/versions`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        message.error(explain(body, response.status));
        setRunTaskId(null);
        return;
      }
      const options = (body as VersionOption[]).filter(
        (row) => row && typeof row.id === "number" && row.archived !== true,
      );
      setVersionOptions(options);
      setChosenVersionId(options[0]?.id ?? null);
    } catch (cause: unknown) {
      setRunTaskId(null);
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setVersionsLoading(false);
    }
  }

  async function triggerRun() {
    if (runTaskId === null || chosenVersionId === null) return;
    const taskId = runTaskId;
    setTriggeringId(taskId);
    try {
      const response = await apiFetch(`/dags/${taskId}/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dag_version_id: chosenVersionId }),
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
      if (runId === null) {
        message.success("Run triggered");
      } else {
        message.success({
          duration: 6,
          content: <FollowUp lead={`Run ${runId} triggered.`} href={`/runs/${runId}`} label="Open run" />,
        });
      }
      setRunTaskId(null);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setTriggeringId(null);
    }
  }

  async function createTask() {
    if (creating) return;
    const name = createName.trim();
    if (!name) {
      message.error("Enter a task name");
      return;
    }
    if (!Number.isInteger(createConcurrency) || createConcurrency < 1) {
      message.error("Concurrency must be an integer of at least 1");
      return;
    }
    setCreating(true);
    try {
      const response = await apiFetch("/dags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, concurrency: createConcurrency }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const createdId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (createdId === null) {
        message.success("Task created");
      } else {
        message.success({
          duration: 6,
          content: (
            <FollowUp
              lead="Task created."
              href={`/tasks/${createdId}/design`}
              label="Open Design"
            />
          ),
        });
      }
      setCreateOpen(false);
      setCreateName("");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCreating(false);
    }
  }

  const needle = keyword.trim().toLowerCase();
  const rows = needle
    ? tasks.filter((task) => task.name.toLowerCase().includes(needle) || String(task.id).includes(needle))
    : tasks;
  const emptyTitle = error ? "Tasks could not be loaded" : needle ? "No matching tasks" : "No tasks yet";
  const emptyHint = error
    ? "Use Retry above to load the list again."
    : needle
      ? "Try another name or id."
      : "Create a task, then open Design and publish a version.";

  const columns: TableColumnsType<TaskRow> = [
    {
      title: "Name",
      dataIndex: "name",
      render: (name: string, row) => (
        <div>
          <Link href={`/tasks/${row.id}`} style={{ color: "#2563EB", lineHeight: "22px" }}>
            {name}
          </Link>
          {row.published ? null : (
            <Tag style={{ marginLeft: 8 }}>Unpublished</Tag>
          )}
          {row.published && row.schedule_enabled ? (
            <Tooltip
              title={
                row.schedule_next_run_at
                  ? `Next run ${formatScheduleTime(row.schedule_next_run_at, row.schedule_timezone ?? null)}`
                  : "Schedule is on"
              }
            >
              <Tag style={{ marginLeft: 8 }}>Schedule on</Tag>
            </Tooltip>
          ) : null}
          <div style={{ color: "#9CA3AF", fontSize: 12, lineHeight: "20px" }}>{row.id}</div>
        </div>
      ),
    },
    {
      title: "Concurrency",
      dataIndex: "concurrency",
      width: 120,
    },
    {
      title: "Status",
      dataIndex: "latest_run",
      render: (latest: RunSummary | null) =>
        latest ? <StatusTag status={latest.status} /> : "—",
    },
    {
      title: "Latest run",
      dataIndex: "latest_run",
      render: (latest: RunSummary | null) =>
        latest ? <Link href={`/runs/${latest.id}`}>{`Run ${latest.id}`}</Link> : "—",
    },
    {
      title: "Updated",
      dataIndex: "updated_at",
      render: (value: string | null) => formatTime(value),
    },
    {
      title: "Actions",
      key: "actions",
      render: (_value: unknown, row) => (
        <Space size={12}>
          {allowTrigger ? (
            <Tooltip title={row.published ? undefined : "Not published yet. You can only edit, debug, and dry-run it."}>
              <span>
                <Button
                  type="link"
                  size="small"
                  style={{ paddingInline: 0 }}
                  disabled={!row.published}
                  loading={triggeringId === row.id}
                  onClick={() => void openRun(row.id)}
                >
                  Run
                </Button>
              </span>
            </Tooltip>
          ) : null}
          {allowConfigure ? (
            <Link href={`/tasks/${row.id}/design`} style={{ color: "#2563EB" }}>
              Design
            </Link>
          ) : null}
          <Link href={`/tasks/${row.id}#settings`} style={{ color: "#2563EB" }}>
            Settings
          </Link>
        </Space>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Tasks"
        description="Open a task for its run history and settings. Run queues a published version."
        extra={
          allowConfigure ? (
            <Button
              type="primary"
              onClick={() => {
                setCreateName("");
                setCreateConcurrency(1);
                setCreateOpen(true);
              }}
            >
              New task
            </Button>
          ) : null
        }
      />
      <Space style={{ marginBottom: 16 }} size={12}>
        <Input.Search
          allowClear
          placeholder="Search tasks"
          style={{ width: 280 }}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Button icon={<ReloadOutlined />} onClick={() => void load()}>
          Refresh
        </Button>
      </Space>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="Could not load tasks"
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
        <Table<TaskRow>
          size="middle"
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          pagination={false}
          onRow={(row) => ({
            onClick: (event) => {
              const target = event.target as HTMLElement;
              if (target.closest("a, button")) return;
              router.push(`/tasks/${row.id}`);
            },
            style: { cursor: "pointer" },
          })}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <EmptyHint title={emptyTitle} hint={emptyHint} />
                }
              />
            ),
          }}
        />
      </div>
      <Modal
        title="Choose a version and run"
        open={runTaskId !== null}
        okText="Run"
        cancelText="Cancel"
        confirmLoading={triggeringId !== null}
        okButtonProps={{ disabled: versionsLoading || chosenVersionId === null }}
        onCancel={() => {
          if (triggeringId === null) setRunTaskId(null);
        }}
        onOk={() => void triggerRun()}
      >
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          The default is the latest unarchived version. Archived versions cannot be selected.
        </Typography.Paragraph>
        {versionsLoading ? (
          <Typography.Text type="secondary">Loading versions</Typography.Text>
        ) : versionOptions.length === 0 ? (
          <Typography.Text type="secondary">No versions available</Typography.Text>
        ) : (
          <Select
            style={{ width: "100%" }}
            value={chosenVersionId ?? undefined}
            onChange={(value: number) => setChosenVersionId(value)}
            options={versionOptions.map((row) => ({
              value: row.id,
              label: `v${row.version}`,
            }))}
          />
        )}
      </Modal>
      <Modal
        title="New task"
        open={createOpen}
        okText="Create"
        cancelText="Cancel"
        confirmLoading={creating}
        onCancel={() => {
          if (!creating) setCreateOpen(false);
        }}
        onOk={() => void createTask()}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Input
            autoFocus
            placeholder="Task name"
            maxLength={255}
            value={createName}
            onChange={(event) => setCreateName(event.target.value)}
            onPressEnter={() => void createTask()}
          />
          <div>
            <div style={{ marginBottom: 4, color: "#374151" }}>Concurrency</div>
            <InputNumber
              min={1}
              precision={0}
              value={createConcurrency}
              onChange={(value) => setCreateConcurrency(typeof value === "number" ? value : 1)}
              style={{ width: "100%" }}
            />
            <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>
              Maximum simultaneous formal runs
            </div>
          </div>
        </div>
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
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") {
    if (detail === "empty graph cannot be published" || detail === "empty graph") {
      return "An empty graph cannot be published";
    }
    if (detail === "version is archived") return "This version is archived and cannot be selected";
    if (detail === "version not found") return "Version not found";
    return detail;
  }
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown; holder?: { run_id?: unknown; status?: unknown } };
    const holder = record.holder;
    if (holder && typeof holder.run_id === "number") {
      const held = typeof holder.status === "string" ? ` (${holder.status})` : "";
      return `Concurrency limit reached. Run ${holder.run_id}${held} is still active, so this trigger was rejected.`;
    }
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
