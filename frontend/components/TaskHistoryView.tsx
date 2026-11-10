"use client";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { ScheduleSettings } from "@/components/ScheduleSettings";
import { StatusTag } from "@/components/StatusTag";
import { TaskDescriptionText } from "@/components/TaskDescriptionText";
import { useTriggerRun } from "@/components/TriggerRunModal";
import { apiFetch } from "@/lib/api";
import { kindLabel, readDisplayKind, type DisplayKind } from "@/lib/runDisplay";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import { useSession } from "@/components/SessionGate";
import { canConfigure, canTrigger } from "@/lib/session";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Breadcrumb, Button, Empty, Input, InputNumber, Segmented, Space, Table, Tabs, Tag, Tooltip, Typography } from "antd";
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
  kind: DisplayKind;
  version: number;
  scheduled?: boolean;
};

type TaskBody = {
  id: number;
  name: string;
  description: string | null;
  concurrency: number;
  published?: boolean;
};

type TaskTab = "settings" | "runs";
type RunKind = "formal" | "debug" | "dry";

const DEFAULT_TAB: TaskTab = "settings";

const panelStyle = {
  background: "#FFFFFF",
  border: "1px solid #E5E7EB",
  borderRadius: 8,
  padding: 20,
} as const;

export function TaskHistoryView({
  taskId,
  initialTab,
}: {
  taskId: string;
  initialTab?: string;
}) {
  const { message } = App.useApp();
  const { me } = useSession();
  const allowConfigure = me ? canConfigure(me.role) : false;
  const allowTrigger = me ? canTrigger(me.role) : false;
  const router = useRouter();
  const tab = parseTab(initialTab) ?? DEFAULT_TAB;
  const [runKind, setRunKind] = useState<RunKind>("formal");
  const [task, setTask] = useState<TaskBody | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [concurrency, setConcurrency] = useState(1);
  const [savingIdentity, setSavingIdentity] = useState(false);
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
      setDescription(typeof loaded.description === "string" ? loaded.description : "");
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

  function selectTab(next: TaskTab) {
    const params = new URLSearchParams(window.location.search);
    if (params.get("tab") === next && window.location.hash === "") return;
    params.set("tab", next);
    router.replace(`/tasks/${taskId}?${params.toString()}`, { scroll: false });
  }

  async function saveIdentity() {
    if (savingIdentity || !task) return;
    const nextName = name.trim();
    const nextDescription = description.trim();
    if (!nextName) {
      message.error("Enter a task name");
      return;
    }
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      message.error("Concurrency must be an integer of at least 1");
      return;
    }
    const nameChanged = nextName !== task.name;
    const descriptionChanged = nextDescription !== (task.description ?? "").trim();
    const concurrencyChanged = concurrency !== task.concurrency;
    if (!nameChanged && !descriptionChanged && !concurrencyChanged) return;
    setSavingIdentity(true);
    try {
      const response = await apiFetch(`/dags/${taskId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: nextName,
          description: nextDescription || null,
          concurrency,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const saved = body as TaskBody;
      const savedName = typeof saved.name === "string" ? saved.name : nextName;
      const savedDescription = typeof saved.description === "string" ? saved.description : "";
      const savedConcurrency = typeof saved.concurrency === "number" ? saved.concurrency : concurrency;
      setName(savedName);
      setDescription(savedDescription);
      setConcurrency(savedConcurrency);
      setTask((current) =>
        current
          ? {
              ...current,
              name: savedName,
              description: savedDescription || null,
              concurrency: savedConcurrency,
            }
          : current,
      );
      message.success(identitySavedMessage(nameChanged, descriptionChanged, concurrencyChanged));
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingIdentity(false);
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
          {row.scheduled ? <Tag>Scheduled</Tag> : null}
          <Tag>{kindLabel(row.kind)}</Tag>
          <Tag>{`v${row.version}`}</Tag>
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
  const savedDescription = typeof task?.description === "string" ? task.description.trim() : "";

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
        detail={
          savedDescription ? (
            <div style={{ marginTop: 6, maxWidth: "min(720px, 100%)" }}>
              <TaskDescriptionText text={savedDescription} block />
            </div>
          ) : null
        }
        description={
          error && !task
            ? "Run history and settings could not be loaded."
            : loading && !task
              ? "Loading run history and settings."
              : allowTrigger
                ? "Run queues a published version. Settings holds the name, concurrency, and schedule. Runs lists formal, debug, and dry history."
                : "Settings holds the name, concurrency, and schedule. Runs lists formal, debug, and dry history."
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
      <Tabs
        activeKey={tab}
        onChange={(key) => {
          const next = parseTab(key);
          if (next) selectTab(next);
        }}
        items={[
          {
            key: "settings",
            label: "Settings",
            children: task ? (
              <div
                id="settings"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 28rem), 1fr))",
                  gap: 16,
                  alignItems: "start",
                }}
              >
                <section>
                  <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16 }}>
                    Identity
                  </Typography.Title>
                  <div style={panelStyle}>
                    <div style={{ marginBottom: 4, color: "#374151" }}>Name</div>
                    {allowConfigure ? (
                      <Input
                        maxLength={255}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        aria-label="Task name"
                      />
                    ) : (
                      <div style={{ lineHeight: "22px" }}>{task.name}</div>
                    )}
                    <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4, marginBottom: 16 }}>
                      Task names are unique. A name already in use is refused.
                    </div>
                    <div style={{ marginBottom: 4, color: "#374151" }}>Description</div>
                    {allowConfigure ? (
                      <Input.TextArea
                        value={description}
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        placeholder="Optional"
                        aria-label="Task description"
                        onChange={(event) => setDescription(event.target.value)}
                      />
                    ) : (
                      <div style={{ whiteSpace: "pre-wrap", lineHeight: "22px", maxHeight: 160, overflow: "auto" }}>
                        {savedDescription || "—"}
                      </div>
                    )}
                    <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4, marginBottom: 16 }}>
                      Optional. The task list and this page show one line. Hover that line for the full text.
                    </div>
                    <div style={{ marginBottom: 4, color: "#374151" }}>Concurrency</div>
                    {allowConfigure ? (
                      <InputNumber
                        min={1}
                        precision={0}
                        value={concurrency}
                        onChange={(value) => setConcurrency(typeof value === "number" ? value : 1)}
                        aria-label="Concurrency"
                        style={{ width: "100%" }}
                      />
                    ) : (
                      <div style={{ lineHeight: "22px" }}>{task.concurrency}</div>
                    )}
                    <div style={{ color: "#6B7280", fontSize: 12, marginTop: 4 }}>
                      Maximum simultaneous formal runs. Debug, try-run, and dry-run do not count.
                    </div>
                    {allowConfigure ? (
                      <div style={{ marginTop: 16 }}>
                        <Button
                          loading={savingIdentity}
                          disabled={
                            name.trim() === task.name &&
                            description.trim() === (task.description ?? "").trim() &&
                            concurrency === task.concurrency
                          }
                          onClick={() => void saveIdentity()}
                        >
                          Save
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </section>
                {task.published ? (
                  <ScheduleSettings taskId={taskId} published allowConfigure={allowConfigure} />
                ) : (
                  <section>
                    <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16 }}>
                      Schedule
                    </Typography.Title>
                    <div style={panelStyle}>
                      <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                        Publish a version from Design before the schedule is available.
                      </Typography.Paragraph>
                    </div>
                  </section>
                )}
              </div>
            ) : null,
          },
          {
            key: "runs",
            label: "Runs",
            children: (
              <RunHistory
                kind={runKind}
                onKind={setRunKind}
                loading={loading}
                error={error}
                published={task?.published === true}
                allowTrigger={allowTrigger}
                formal={{ rows: runs, page: formalPage, total: formalTotal, onPageChange: setFormalPage }}
                debug={{ rows: debugRuns, page: debugPage, total: debugTotal, onPageChange: setDebugPage }}
                dry={{ rows: dryRuns, page: dryPage, total: dryTotal, onPageChange: setDryPage }}
                columns={columns}
                onOpen={(id) => router.push(`/runs/${id}`)}
              />
            ),
          },
        ]}
      />
      {triggerModal}
    </>
  );
}

type RunPage = {
  rows: RunRow[];
  page: number;
  total: number;
  onPageChange: (page: number) => void;
};

function RunHistory({
  kind,
  onKind,
  loading,
  error,
  published,
  allowTrigger,
  formal,
  debug,
  dry,
  columns,
  onOpen,
}: {
  kind: RunKind;
  onKind: (kind: RunKind) => void;
  loading: boolean;
  error: string | null;
  published: boolean;
  allowTrigger: boolean;
  formal: RunPage;
  debug: RunPage;
  dry: RunPage;
  columns: TableColumnsType<RunRow>;
  onOpen: (id: number) => void;
}) {
  const active = runSlice(kind, formal, debug, dry);
  const copy = runCopy(kind, error !== null, published, allowTrigger);
  return (
    <div>
      <Segmented<RunKind>
        aria-label="Run kind"
        value={kind}
        onChange={(value) => {
          if (isRunKind(value)) onKind(value);
        }}
        options={[
          { label: "Formal", value: "formal" },
          { label: "Debug", value: "debug" },
          { label: "Dry", value: "dry" },
        ]}
      />
      <div style={{ height: 12 }} />
      <RunTable
        rows={active.rows}
        loading={loading}
        emptyTitle={copy.title}
        emptyHint={copy.hint}
        onOpen={onOpen}
        columns={columns}
        page={active.page}
        total={active.total}
        onPageChange={active.onPageChange}
      />
    </div>
  );
}

function RunTable({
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
  const kind = readDisplayKind(row.kind);
  if (kind === null || typeof row.version !== "number" || !Number.isInteger(row.version)) return null;
  return {
    id: row.id,
    status: row.status,
    kind,
    version: row.version,
    triggered_by: typeof row.triggered_by === "string" ? row.triggered_by : null,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
    started_at: typeof row.started_at === "string" ? row.started_at : null,
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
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

function parseTab(value: string | undefined): TaskTab | null {
  if (value === "settings" || value === "runs") return value;
  return null;
}

function isRunKind(value: string | number): value is RunKind {
  return value === "formal" || value === "debug" || value === "dry";
}

function runSlice(kind: RunKind, formal: RunPage, debug: RunPage, dry: RunPage): RunPage {
  switch (kind) {
    case "formal":
      return formal;
    case "debug":
      return debug;
    case "dry":
      return dry;
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function runCopy(
  kind: RunKind,
  failed: boolean,
  published: boolean,
  allowTrigger: boolean,
): { title: string; hint: string } {
  if (failed) {
    switch (kind) {
      case "formal":
        return { title: "Formal runs could not be loaded", hint: "Use Retry above to load them again." };
      case "debug":
        return { title: "Debug runs could not be loaded", hint: "Use Retry above to load them again." };
      case "dry":
        return { title: "Dry runs could not be loaded", hint: "Use Retry above to load them again." };
      default: {
        const unexpected: never = kind;
        return unexpected;
      }
    }
  }
  switch (kind) {
    case "formal":
      return {
        title: "No formal runs yet",
        hint:
          published && allowTrigger
            ? "Use Run above to queue a published version."
            : "Runs triggered after publish show up here.",
      };
    case "debug":
      return {
        title: "No debug runs yet",
        hint: "Debug and try-runs from Design show up here and do not become formal runs.",
      };
    case "dry":
      return {
        title: "No dry runs yet",
        hint: "Dry runs from Design show up here. A dry run does not execute operators. Failure reasons are in the run log.",
      };
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function identitySavedMessage(
  nameChanged: boolean,
  descriptionChanged: boolean,
  concurrencyChanged: boolean,
): string {
  const changed = [
    nameChanged ? "Name" : null,
    descriptionChanged ? "Description" : null,
    concurrencyChanged ? "Concurrency" : null,
  ].filter((part): part is string => part !== null);
  if (changed.length === 0) return "Saved";
  if (changed.length === 1) return `${changed[0]} saved`;
  if (changed.length === 2) return `${changed[0]} and ${changed[1].toLowerCase()} saved`;
  return "Name, description, and concurrency saved";
}
