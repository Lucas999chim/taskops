"use client";

import { Forbidden } from "@/components/Forbidden";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import { canMutateRun } from "@/lib/session";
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
  theme,
} from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";

const CLEAR_CONFIRM_TEXT = "我知晓无自动回滚，确认";

const REASON_TEXT: Record<string, string> = {
  clear_refused_while_queued_or_running: "状态为 queued 或 running，Clear 已拒绝。",
  confirm_text_mismatch: "确认文案必须完全等于「我知晓无自动回滚，确认」。",
  downstream_traversal_failed: "下游遍历失败，这次 Clear 已整单拒绝。",
  single_run: "该任务已有排队或运行中的运行，Clear 已拒绝。",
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
};

const STATUS_COLOR: Record<string, string> = {
  queued: "default",
  running: "processing",
  success: "success",
  failed: "error",
  cancelled: "warning",
};

function StatusTag({ status }: { status: string }) {
  return <Tag color={STATUS_COLOR[status] ?? "default"}>{status}</Tag>;
}

export function RunDetailView({ runId }: { runId: string }) {
  const { message, modal } = App.useApp();
  const { me } = useSession();
  const { token } = theme.useToken();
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
  const [reloadToken, setReloadToken] = useState(0);
  const attemptsRef = useRef<AttemptRow[]>([]);
  const logBodyRef = useRef<HTMLPreElement>(null);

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
        setLoadError(error instanceof Error ? error.message : "请求失败");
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
          setLogError("日志响应格式不正确");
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
        setLogError(error instanceof Error ? error.message : "请求失败");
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

  useEffect(() => {
    const node = logBodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [logText]);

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

  const attemptColumns: TableColumnsType<AttemptRow> = [
    { title: "#", dataIndex: "id", width: 72 },
    { title: "节点", dataIndex: "node_id", render: (value: string | null) => value ?? "—" },
    { title: "算子", dataIndex: "operator", render: (value: string | null) => value ?? "—" },
    {
      title: "状态",
      dataIndex: "status",
      render: (value: string) => <StatusTag status={value} />,
    },
    {
      title: "起止",
      key: "span",
      render: () => "—",
    },
    {
      title: "耗时",
      key: "duration",
      render: () => "—",
    },
    {
      title: "日志",
      key: "log",
      render: (_value: unknown, row: AttemptRow) => (
        <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => openLog(row.id)}>
          日志
        </Button>
      ),
    },
  ];

  const clearBlocked = run?.status === "queued" || run?.status === "running";
  const allowClear = Boolean(
    me && run && canMutateRun(me.role, me.username, run.triggered_by),
  );
  const taskLabel = run?.dag_name?.trim() ? run.dag_name : "";
  const taskHref = run ? `/tasks/${run.dag_id}` : "/tasks";
  const attempts = run?.attempts ?? [];
  const logEmpty = !logLoading && !logError && logText === "";

  async function performClear() {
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
    message.success("Clear 已执行");
  }

  function confirmClear() {
    modal.confirm({
      title: "清除此运行记录？",
      content: "将删除本运行及 Attempt 数据，且不可恢复。",
      okText: "Clear",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: () => performClear(),
    });
  }

  if (forbidden) return <Forbidden />;

  return (
    <>
      <Breadcrumb
        style={{ marginBottom: 12 }}
        items={[
          { title: <Link href="/runs">运行</Link> },
          ...(taskLabel
            ? [{ title: <Link href={taskHref}>{taskLabel}</Link> }]
            : []),
          { title: `运行 ${runId}` },
        ]}
      />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Space size={12} align="center">
          <Typography.Title
            level={4}
            style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
          >
            {`运行 ${runId}`}
          </Typography.Title>
          {run ? <StatusTag status={run.status} /> : null}
          {run?.dry_run ? <Tag>空跑</Tag> : null}
          {run?.debug && !run.dry_run ? <Tag>调试</Tag> : null}
          {run?.try_node_id ? <Tag>{`试运行 ${run.try_node_id}`}</Tag> : null}
        </Space>
        <Space size={12}>
          <Button onClick={() => openLog(attempts.at(-1)?.id ?? null)}>查看日志</Button>
          {allowClear ? (
            <Button danger type="primary" disabled={clearBlocked} onClick={confirmClear}>
              Clear
            </Button>
          ) : null}
        </Space>
      </div>
      {run?.dry_run ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          title="这是一次空跑"
          description="只检查了图、配置和连接能否解析，没有执行算子，也没有改下游数据。失败原因写在节点日志里。"
        />
      ) : null}
      {loadError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="运行加载失败"
          description={loadError}
          action={
            <Button size="small" onClick={() => setReloadToken((value) => value + 1)}>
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
              label: "任务",
              children: taskLabel ? <Link href={taskHref}>{taskLabel}</Link> : "—",
            },
            { key: "actor", label: "触发", children: run?.triggered_by ?? "—" },
            {
              key: "span",
              label: "起止",
              children: formatRange(run?.started_at ?? null, run?.finished_at ?? null),
            },
            {
              key: "duration",
              label: "耗时",
              children: formatDuration(run?.started_at ?? null, run?.finished_at ?? null),
            },
            { key: "attempts", label: "Attempt", children: run ? String(attempts.length) : "—" },
          ]}
        />
      </div>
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
          pagination={false}
          locale={{ emptyText: loadError ?? "还没有 Attempt" }}
        />
      </div>
      <Drawer
        title="日志"
        width={480}
        open={drawerOpen}
        onClose={closeLog}
        styles={{ body: { background: "#FFFFFF" } }}
      >
        <Select
          style={{ width: "100%", marginBottom: 12 }}
          placeholder="选择 Attempt"
          value={logAttemptId ?? undefined}
          disabled={attempts.length === 0}
          options={attempts.map((row) => ({
            value: row.id,
            label: attemptLabel(row),
          }))}
          onChange={(value) => openLog(value)}
        />
        {logError ? (
          <Alert type="error" showIcon style={{ marginBottom: 12 }} title={logError} />
        ) : null}
        {logEmpty ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无日志" />
        ) : (
          <pre
            ref={logBodyRef}
            style={{
              margin: 0,
              minHeight: 240,
              maxHeight: "calc(100vh - 220px)",
              overflow: "auto",
              padding: 16,
              borderRadius: 8,
              background: "#F3F4F6",
              color: "#1F2937",
              fontFamily: token.fontFamilyCode,
              fontSize: 12,
              lineHeight: "20px",
              whiteSpace: "pre-wrap",
            }}
          >
            {logLoading && logText === "" ? "正在读取日志" : logText}
          </pre>
        )}
        {logEof && logText !== "" ? (
          <Typography.Paragraph type="secondary" style={{ margin: "12px 0 0", fontSize: 12 }}>
            {`已读到当前末尾（${logOffset} 字节）。`}
          </Typography.Paragraph>
        ) : null}
      </Drawer>
    </>
  );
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
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} 分 ${rest} 秒`;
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
    return `请求失败（${status}）`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return `请求格式不正确（${status}）`;
  if (detail && typeof detail === "object" && "reason" in detail) {
    const reason = String((detail as { reason: unknown }).reason);
    const text = REASON_TEXT[reason] ?? reason;
    if ("cause" in detail && (detail as { cause?: unknown }).cause) {
      return `${text}（${String((detail as { cause: unknown }).cause)}）`;
    }
    return text;
  }
  return `请求失败（${status}）`;
}
