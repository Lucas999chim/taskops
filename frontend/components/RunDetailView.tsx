"use client";

import { useEffect, useRef, useState } from "react";
import { Alert, App, Button, Descriptions, Input, Modal, Switch, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { PageHeader } from "@/components/PageHeader";

const CLEAR_CONFIRM_TEXT = "我知晓无自动回滚，确认";
const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";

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
  status: string;
  triggered_by: string | null;
  attempts: AttemptRow[];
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
  const { message } = App.useApp();
  const [run, setRun] = useState<RunBody | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [cascade, setCascade] = useState(true);
  const [confirmText, setConfirmText] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [logAttemptId, setLogAttemptId] = useState<number | null>(null);
  const [logText, setLogText] = useState("");
  const [logOffset, setLogOffset] = useState(0);
  const [logEof, setLogEof] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<number | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const attemptsRef = useRef<AttemptRow[]>([]);
  const logBodyRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const controller = new AbortController();

    async function load() {
      try {
        const response = await fetch(`${apiBase}/runs/${runId}`, { signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setRun(null);
          setLoadError(explainFailure(body, response.status));
          return;
        }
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
        const response = await fetch(
          `${apiBase}/runs/${runId}/attempts/${attemptId}/log?offset=${offset}`,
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

  function openLog(row: AttemptRow) {
    setLogAttemptId(row.id);
    setLogText("");
    setLogOffset(0);
    setLogEof(false);
    setLogError(null);
    setLogLoading(true);
  }

  async function downloadLog(attemptId: number) {
    setDownloadingId(attemptId);
    try {
      const response = await fetch(
        `${apiBase}/runs/${runId}/attempts/${attemptId}/log?download=true`,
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
      anchor.download = `${attemptId}.log`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (error: unknown) {
      message.error(error instanceof Error ? error.message : "下载失败");
    } finally {
      setDownloadingId(null);
    }
  }

  const attemptColumns: TableColumnsType<AttemptRow> = [
    { title: "Attempt", dataIndex: "id" },
    { title: "节点", dataIndex: "node_id", render: (value: string | null) => value ?? "—" },
    { title: "算子", dataIndex: "operator", render: (value: string | null) => value ?? "—" },
    { title: "次数", dataIndex: "attempt_number" },
    {
      title: "Attempt 状态",
      dataIndex: "status",
      render: (value: string) => <StatusTag status={value} />,
    },
    {
      title: "历史",
      dataIndex: "read_only",
      render: (value: boolean) => (value ? "只读" : "当前"),
    },
    {
      title: "日志",
      dataIndex: "log_path",
      render: (_value: string | null, row: AttemptRow) => (
        <span style={{ display: "inline-flex", gap: 8 }}>
          <Button size="small" onClick={() => openLog(row)}>
            查看
          </Button>
          <Button size="small" onClick={() => void downloadLog(row.id)} loading={downloadingId === row.id}>
            下载
          </Button>
        </span>
      ),
    },
  ];

  const clearBlocked = run?.status === "queued" || run?.status === "running";

  function openClear() {
    if (clearBlocked) return;
    setCascade(true);
    setConfirmText("");
    setConfirmError(null);
    setOpen(true);
  }

  async function submitClear() {
    if (confirmText !== CLEAR_CONFIRM_TEXT) {
      setConfirmError("确认文案必须完全等于「我知晓无自动回滚，确认」。");
      return;
    }
    setSubmitting(true);
    setConfirmError(null);
    try {
      const response = await fetch(`${apiBase}/runs/${runId}/clear`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm_text: confirmText, cascade }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const text = explainFailure(body, response.status);
        setConfirmError(text);
        message.error(text);
        return;
      }
      setRun(body as RunBody);
      setReloadToken((value) => value + 1);
      setOpen(false);
      message.success(
        `Clear 已执行，运行仍是 ${runId}。级联下游：${cascade ? "开启" : "关闭"}。`,
      );
    } catch (error: unknown) {
      const text = error instanceof Error ? error.message : "请求失败";
      setConfirmError(text);
      message.error(text);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <PageHeader
        title={`运行 ${runId}`}
        description="Worker 按拓扑执行 bash、sql_execute、ssh 和 python。排队或运行中时，Attempt 状态会自动刷新。timedelta 不执行。"
      />
      <Descriptions
        bordered
        column={1}
        style={{ marginBottom: 16 }}
        items={[
          {
            key: "status",
            label: "状态",
            children: run ? <StatusTag status={run.status} /> : loadError ? loadError : "正在读取运行",
          },
          {
            key: "lifecycle",
            label: "生命周期",
            children: "queued → running → success | failed | cancelled。Clear 把终态重新放回 queued。",
          },
          {
            key: "actor",
            label: "触发人",
            children: run?.triggered_by ?? "—",
          },
        ]}
      />
      <Table<AttemptRow>
        style={{ marginBottom: 16 }}
        rowKey="id"
        columns={attemptColumns}
        dataSource={run?.attempts ?? []}
        pagination={false}
        locale={{ emptyText: loadError ?? "还没有 Attempt" }}
      />
      <Alert
        type="warning"
        showIcon
        title="Clear"
        description="状态为 queued 或 running 时拒绝。级联下游默认开启，可以关掉。确认文案必须完全是「我知晓无自动回滚，确认」。没有自动回滚。"
      />
      <Button
        style={{ marginTop: 12 }}
        onClick={openClear}
        disabled={clearBlocked}
        title={clearBlocked ? "排队或运行中不能 Clear" : undefined}
      >
        Clear
      </Button>
      <Modal
        title="Clear"
        open={open}
        okText="确认"
        cancelText="取消"
        confirmLoading={submitting}
        onCancel={() => {
          if (!submitting) setOpen(false);
        }}
        onOk={submitClear}
      >
        <Typography.Paragraph>
          确认后会在同一个 run_id 上追加 Attempt。旧 Attempt 变为只读，不会自动回滚。
        </Typography.Paragraph>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
          <Switch checked={cascade} onChange={setCascade} aria-label="级联下游" />
          <span>级联下游</span>
        </div>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          默认开启。关掉后只重新尝试起始节点，不走到下游。
        </Typography.Paragraph>
        <Input
          aria-label="Clear 确认文案"
          value={confirmText}
          placeholder={CLEAR_CONFIRM_TEXT}
          status={confirmError ? "error" : undefined}
          onChange={(event) => {
            setConfirmText(event.target.value);
            setConfirmError(null);
          }}
        />
        {confirmError ? (
          <Typography.Text type="danger">{confirmError}</Typography.Text>
        ) : null}
      </Modal>
      <Modal
        title={logAttemptId === null ? "日志" : `Attempt ${logAttemptId} 日志`}
        open={logAttemptId !== null}
        width={720}
        onCancel={() => setLogAttemptId(null)}
        footer={[
          <Button key="close" onClick={() => setLogAttemptId(null)}>
            关闭
          </Button>,
          <Button
            key="download"
            type="primary"
            disabled={logAttemptId === null}
            loading={downloadingId === logAttemptId}
            onClick={() => {
              if (logAttemptId !== null) void downloadLog(logAttemptId);
            }}
          >
            下载
          </Button>,
        ]}
      >
        <Typography.Paragraph type="secondary">
          {logEof
            ? `已按字节 offset 读到当前末尾（${logOffset} 字节）。运行中的 Attempt 会继续读取新增内容。`
            : `正在按字节 offset 续读（已读 ${logOffset} 字节），不会重新请求已读内容。`}
        </Typography.Paragraph>
        <pre
          ref={logBodyRef}
          style={{ whiteSpace: "pre-wrap", margin: 0, maxHeight: 360, overflow: "auto" }}
        >
          {logError ?? (logLoading && logText === "" ? "正在读取日志" : logText === "" ? "日志还是空的。" : logText)}
        </pre>
      </Modal>
    </>
  );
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
    return `Clear 失败（${status}）`;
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
  return `Clear 失败（${status}）`;
}
