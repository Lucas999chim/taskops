"use client";

import { AttemptLog } from "@/components/AttemptLog";
import { EmptyHint } from "@/components/EmptyHint";
import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import {
  RunSnapshotDiagram,
  attemptIdForNode,
  snapshotNodeCount,
} from "@/components/RunSnapshotDiagram";
import { useSession } from "@/components/SessionGate";
import { StatusTag } from "@/components/StatusTag";
import { apiFetch } from "@/lib/api";
import { usePinnedLogScroll } from "@/lib/usePinnedLogScroll";
import { canMutateRun } from "@/lib/session";
import { DownloadOutlined } from "@ant-design/icons";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  App,
  Breadcrumb,
  Button,
  Descriptions,
  Drawer,
  Empty,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";

const CLEAR_CONFIRM_TEXT = "我知晓无自动回滚，确认";

const REASON_TEXT: Record<string, string> = {
  clear_refused_while_queued_or_running: "Clear was refused because the status is queued or running.",
  confirm_text_mismatch: "Confirmation text must exactly equal “我知晓无自动回滚，确认”.",
  downstream_traversal_failed: "Downstream traversal failed, so this Clear was refused entirely.",
  concurrency: "This task is already at its concurrency limit, so Clear was refused.",
};

type AttemptRow = {
  id: number;
  node_id: string | null;
  operator: string | null;
  attempt_number: number;
  status: string;
  read_only: boolean;
  log_path: string | null;
};

type RunBody = {
  id: number;
  dag_id: number;
  status: string;
  triggered_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  attempts: AttemptRow[];
  dag_name?: string;
  debug?: boolean;
  try_node_id?: string | null;
  dry_run?: boolean;
  scheduled?: boolean;
  definition?: unknown;
};

export function RunDetailView({ runId }: { runId: string }) {
  const { message, modal } = App.useApp();
  const { me } = useSession();
  const [run, setRun] = useState<RunBody | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [logAttemptId, setLogAttemptId] = useState<number | null>(null);
  const [logText, setLogText] = useState("");
  const [logOffset, setLogOffset] = useState(0);
  const [logEof, setLogEof] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  // In-flight Cancel request. The response status is cancelled.
  const [cancelling, setCancelling] = useState(false);
  const attemptsRef = useRef<AttemptRow[]>([]);
  const logBodyRef = useRef<HTMLDivElement>(null);
  const onLogScroll = usePinnedLogScroll(logBodyRef, logText, logAttemptId);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const controller = new AbortController();

    async function load() {
      try {
        const response = await apiFetch(`/runs/${runId}`, { signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setRun(null);
          if (response.status === 403) {
            setForbidden(true);
            setLoadError(null);
            return;
          }
          setForbidden(false);
          setLoadError(explainFailure(body, response.status));
          return;
        }
        setForbidden(false);
        const next = body as RunBody;
        setRun(next);
        setLoadError(null);
        if (next.status === "queued" || next.status === "running") {
          timer = window.setTimeout(() => {
            if (!stopped) void load();
          }, 1000);
        }
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setRun(null);
        setLoadError(error instanceof Error ? error.message : "Request failed");
      }
    }

    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [runId, reloadToken]);

  useEffect(() => {
    attemptsRef.current = run?.attempts ?? [];
  }, [run]);

  useEffect(() => {
    if (logAttemptId === null) return;
    const attemptId = logAttemptId;
    let stopped = false;
    let timer = 0;
    let offset = 0;
    let text = "";
    const controller = new AbortController();

    async function pull() {
      try {
        const response = await apiFetch(`/runs/${runId}/attempts/${attemptId}/log?offset=${offset}`,
          { signal: controller.signal },
        );
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setLogError(explainFailure(body, response.status));
          setLogLoading(false);
          return;
        }
        const chunk = parseLogChunk(body);
        if (!chunk) {
          setLogError("Log response has an unexpected format");
          setLogLoading(false);
          return;
        }
        const advanced = chunk.nextOffset > offset;
        text += chunk.content;
        offset = chunk.nextOffset;
        setLogText(text);
        setLogOffset(offset);
        setLogEof(chunk.eof);
        setLogError(null);
        setLogLoading(false);
        const row = attemptsRef.current.find((item) => item.id === attemptId);
        const live = row === undefined || row.status === "queued" || row.status === "running";
        if (stopped) return;
        if (!chunk.eof && advanced && chunk.content.length > 0) {
          timer = window.setTimeout(() => void pull(), 0);
          return;
        }
        if (!chunk.eof || live) {
          timer = window.setTimeout(() => void pull(), 1000);
        }
      } catch (error: unknown) {
        if (stopped || (error instanceof DOMException && error.name === "AbortError")) return;
        setLogError(error instanceof Error ? error.message : "Request failed");
        setLogLoading(false);
      }
    }

    void pull();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [logAttemptId, runId]);

  function openLog(attemptId: number | null) {
    setDrawerOpen(true);
    setLogAttemptId(attemptId);
    setLogText("");
    setLogOffset(0);
    setLogEof(false);
    setLogError(null);
    setLogLoading(attemptId !== null);
  }

  function closeLog() {
    setDrawerOpen(false);
    setLogAttemptId(null);
  }

  async function downloadLog() {
    if (logAttemptId === null) return;
    setDownloading(true);
    try {
      const response = await apiFetch(
        `/runs/${runId}/attempts/${logAttemptId}/log?download=true`,
      );
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        message.error(explainFailure(body, response.status));
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${logAttemptId}.log`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error: unknown) {
      message.error(error instanceof Error ? error.message : "Download failed");
    } finally {
      setDownloading(false);
    }
  }

  const attemptColumns: TableColumnsType<AttemptRow> = [
    { title: "#", dataIndex: "id", width: 72 },
    { title: "Node", dataIndex: "node_id", render: (value: string | null) => value ?? "—" },
    { title: "Operator", dataIndex: "operator", render: (value: string | null) => value ?? "—" },
    {
      title: "Status",
      dataIndex: "status",
      render: (value: string) => <StatusTag status={value} />,
    },
    {
      title: "Span",
      key: "span",
      render: () => "—",
    },
    {
      title: "Duration",
      key: "duration",
      render: () => "—",
    },
    {
      title: "Log",
      key: "log",
      render: (_value: unknown, row: AttemptRow) => (
        <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => openLog(row.id)}>
          Log
        </Button>
      ),
    },
  ];

  const inProgress = run?.status === "queued" || run?.status === "running";
  const clearBlocked = inProgress;
  const allowMutate = Boolean(
    me && run && canMutateRun(me.role, me.username, run.triggered_by),
  );
  const allowCancel = allowMutate && inProgress;
  const allowRetry = allowMutate && run?.status === "failed";
  const allowClear = allowMutate;
  const loading = run === null && !loadError;
  const taskLabel = run?.dag_name?.trim() ? run.dag_name : "";
  const taskHref = run ? `/tasks/${run.dag_id}` : "/tasks";
  const attempts = run?.attempts ?? [];
  const logEmpty = !logLoading && !logError && logText === "";

  async function performCancel() {
    setCancelling(true);
    try {
      const response = await apiFetch(`/runs/${runId}/cancel`, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const text = explainFailure(body, response.status);
        message.error(text);
        throw new Error(text);
      }
      setRun(body as RunBody);
      setReloadToken((value) => value + 1);
      message.success("Run cancelled");
    } finally {
      setCancelling(false);
    }
  }

  async function performReopen(kind: "clear" | "retry") {
    const response = await apiFetch(`/runs/${runId}/clear`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm_text: CLEAR_CONFIRM_TEXT, cascade: true }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const text = explainFailure(body, response.status);
      message.error(text);
      throw new Error(text);
    }
    setRun(body as RunBody);
    setReloadToken((value) => value + 1);
    message.success(reopenMessage(kind));
  }

  function confirmCancel() {
    modal.confirm({
      title: "Cancel this run?",
      content:
        "The run becomes cancelled immediately. Queued work is released. Work already running stops on a best-effort basis.",
      okText: "Cancel run",
      cancelText: "Back",
      okButtonProps: { danger: true },
      onOk: () => performCancel(),
    });
  }

  function confirmRetry() {
    modal.confirm({
      title: "Retry this failed run?",
      content:
        "This reopens the same run. Previous attempts stay read-only, and the snapshot is queued again.",
      okText: "Retry",
      cancelText: "Cancel",
      onOk: () => performReopen("retry"),
    });
  }

  function confirmClear() {
    modal.confirm({
      title: "Clear this run?",
      content:
        "This reopens the same run. Previous attempts stay read-only, and the snapshot is queued again.",
      okText: "Clear",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => performReopen("clear"),
    });
  }

  function openNodeLog(nodeId: string) {
    const attemptId = attemptIdForNode(attempts, nodeId);
    if (attemptId === null) {
      message.info("This node has no log yet");
      return;
    }
    openLog(attemptId);
  }

  if (forbidden) return <Forbidden />;

  return (
    <>
      <Breadcrumb
        style={{ marginBottom: 8 }}
        items={[
          { title: <Link href="/runs">Runs</Link> },
          ...(taskLabel
            ? [{ title: <Link href={taskHref}>{taskLabel}</Link> }]
            : []),
          { title: `Run ${runId}` },
        ]}
      />
      <PageHeader
        title={`Run ${runId}`}
        description={
          loadError
            ? "This run could not be loaded."
            : loading
              ? "Loading this run."
              : "Open the log from the header or from a node on the snapshot."
        }
        tags={
          run ? (
            <Space size={8}>
              <StatusTag status={run.status} />
              {run.scheduled ? <Tag>Scheduled</Tag> : null}
              {run.dry_run ? <Tag>Dry run</Tag> : null}
              {run.debug && !run.dry_run ? <Tag>Debug</Tag> : null}
              {run.try_node_id ? <Tag>{`Try run ${run.try_node_id}`}</Tag> : null}
            </Space>
          ) : null
        }
        extra={
          <Space size={12}>
            {allowCancel ? (
              <Button danger loading={cancelling} onClick={confirmCancel}>
                Cancel
              </Button>
            ) : null}
            {allowClear && !allowRetry ? (
              <Button danger disabled={clearBlocked} onClick={confirmClear}>
                Clear
              </Button>
            ) : null}
            <Button
              type={allowRetry ? "default" : "primary"}
              disabled={!run}
              onClick={() => openLog(attempts.at(-1)?.id ?? null)}
            >
              View log
            </Button>
            {allowRetry ? (
              <Button type="primary" onClick={confirmRetry}>
                Retry
              </Button>
            ) : null}
          </Space>
        }
      />
      {run?.dry_run ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          title="This is a dry run"
          description="Only the graph, configuration, and whether connections resolve were checked. Operators were not executed, and downstream data was not changed. Failure reasons are in the node logs."
        />
      ) : null}
      {loadError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="Could not load the run"
          description={loadError}
          action={
            <Button size="small" onClick={() => setReloadToken((value) => value + 1)}>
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
          padding: 20,
          marginBottom: 16,
        }}
      >
        <Descriptions
          size="small"
          column={3}
          items={[
            { key: "id", label: "ID", children: run ? String(run.id) : runId },
            {
              key: "task",
              label: "Task",
              children: taskLabel ? <Link href={taskHref}>{taskLabel}</Link> : "—",
            },
            { key: "actor", label: "Triggered by", children: run?.triggered_by ?? "—" },
            {
              key: "span",
              label: "Span",
              children: formatRange(run?.started_at ?? null, run?.finished_at ?? null),
            },
            {
              key: "duration",
              label: "Duration",
              children: formatDuration(run?.started_at ?? null, run?.finished_at ?? null),
            },
            { key: "attempts", label: "Attempt", children: run ? String(attempts.length) : "—" },
          ]}
        />
      </div>
      {run ? (
        <div
          style={{
            background: "#FFFFFF",
            border: "1px solid #E5E7EB",
            borderRadius: 8,
            padding: 20,
            marginBottom: 16,
          }}
        >
          <Typography.Title level={5} style={{ margin: 0, fontSize: 16, lineHeight: "24px" }}>
            Snapshot
          </Typography.Title>
          <Typography.Paragraph type="secondary" style={{ margin: "6px 0 12px" }}>
            Read-only graph for this run. It does not change the design canvas.
          </Typography.Paragraph>
          {snapshotNodeCount(run.definition) === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <EmptyHint
                  title="This run has no graph snapshot"
                  hint="The snapshot is the graph captured when the run was queued."
                />
              }
            />
          ) : (
            <RunSnapshotDiagram
              definition={run.definition}
              attempts={attempts}
              runStatus={run.status}
              onOpenNode={openNodeLog}
            />
          )}
        </div>
      ) : null}
      <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16, lineHeight: "24px" }}>
        Attempts
      </Typography.Title>
      <div
        style={{
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <Table<AttemptRow>
          size="middle"
          rowKey="id"
          columns={attemptColumns}
          dataSource={attempts}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <EmptyHint
                    title={loadError ? "Attempts could not be loaded" : "No attempts yet"}
                    hint={
                      loadError
                        ? "Use Retry above to load this run again."
                        : "Attempts show up here after the run starts."
                    }
                  />
                }
              />
            ),
          }}
        />
      </div>
      <Drawer
        title="Log"
        size={800}
        open={drawerOpen}
        onClose={closeLog}
        styles={{ body: { background: "#FFFFFF" } }}
      >
        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <Select
            style={{ flex: 1, minWidth: 0 }}
            placeholder="Select an attempt"
            value={logAttemptId ?? undefined}
            disabled={attempts.length === 0}
            options={attempts.map((row) => ({
              value: row.id,
              label: attemptLabel(row),
            }))}
            onChange={(value) => openLog(value)}
          />
          <Button
            icon={<DownloadOutlined />}
            disabled={logAttemptId === null}
            loading={downloading}
            onClick={() => void downloadLog()}
          >
            Download
          </Button>
        </div>
        {logError ? (
          <Alert type="error" showIcon style={{ marginBottom: 12 }} title={logError} />
        ) : null}
        {logEmpty ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <EmptyHint
                title="No log yet"
                hint="Log lines show up here after the attempt starts writing output."
              />
            }
          />
        ) : (
          <div
            ref={logBodyRef}
            onScroll={onLogScroll}
            style={{
              margin: 0,
              minHeight: 240,
              maxHeight: "calc(100vh - 220px)",
              overflow: "auto",
              padding: 16,
              borderRadius: 8,
              background: "#F3F4F6",
              color: "#1F2937",
            }}
          >
            {logLoading && logText === "" ? "Reading log" : <AttemptLog text={logText} />}
          </div>
        )}
        {logEof && logText !== "" ? (
          <Typography.Paragraph type="secondary" style={{ margin: "12px 0 0", fontSize: 12 }}>
            {`Read through the current end (${logOffset} bytes).`}
          </Typography.Paragraph>
        ) : null}
      </Drawer>
    </>
  );
}

function reopenMessage(kind: "clear" | "retry"): string {
  switch (kind) {
    case "clear":
      return "Clear completed";
    case "retry":
      return "Retry queued";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function attemptLabel(row: AttemptRow): string {
  const operator = row.operator ? ` · ${row.operator}` : "";
  const node = row.node_id ? ` · ${row.node_id}` : "";
  return `#${row.id}${operator}${node}`;
}

function formatRange(start: string | null, end: string | null): string {
  if (!start && !end) return "—";
  return `${formatTime(start)} – ${formatTime(end)}`;
}

function formatTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(start: string | null, end: string | null): string {
  if (!start || !end) return "—";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} min ${rest} s`;
}

function parseLogChunk(
  body: unknown,
): { content: string; nextOffset: number; eof: boolean } | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.content !== "string") return null;
  if (typeof record.next_offset !== "number" || !Number.isInteger(record.next_offset) || record.next_offset < 0) {
    return null;
  }
  if (typeof record.eof !== "boolean") return null;
  return { content: record.content, nextOffset: record.next_offset, eof: record.eof };
}

function explainFailure(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return `Request body is invalid (${status})`;
  if (detail && typeof detail === "object" && "reason" in detail) {
    const reason = String((detail as { reason: unknown }).reason);
    const text = REASON_TEXT[reason] ?? reason;
    if ("cause" in detail && (detail as { cause?: unknown }).cause) {
      return `${text} (${String((detail as { cause: unknown }).cause)})`;
    }
    return text;
  }
  if (detail && typeof detail === "object" && "message" in detail) {
    const messageText = (detail as { message: unknown }).message;
    if (messageText === "invalid transition") return "This run can no longer be changed that way.";
    if (typeof messageText === "string" && messageText) return messageText;
  }
  return `Request failed (${status})`;
}
