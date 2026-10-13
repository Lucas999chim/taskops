"use client";

import { useEffect, useState } from "react";
import { Alert, App, Button, Descriptions, Input, Modal, Switch, Table, Typography } from "antd";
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

const attemptColumns: TableColumnsType<AttemptRow> = [
  { title: "Attempt", dataIndex: "id" },
  { title: "节点", dataIndex: "node_id", render: (value: string | null) => value ?? "—" },
  { title: "次数", dataIndex: "attempt_number" },
  { title: "状态", dataIndex: "status" },
  {
    title: "历史",
    dataIndex: "read_only",
    render: (value: boolean) => (value ? "只读" : "当前"),
  },
];

export function RunDetailView({ runId }: { runId: string }) {
  const { message } = App.useApp();
  const [run, setRun] = useState<RunBody | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [cascade, setCascade] = useState(true);
  const [confirmText, setConfirmText] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${apiBase}/runs/${runId}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok) {
          setRun(null);
          setLoadError(explainFailure(body, response.status));
          return;
        }
        setRun(body as RunBody);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setRun(null);
        setLoadError(error instanceof Error ? error.message : "请求失败");
      });
    return () => controller.abort();
  }, [runId]);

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
        description="Clear 走 POST /runs/{id}/clear。同一个 run_id 会追加新的 Attempt，旧 Attempt 保持只读。"
      />
      <Descriptions
        bordered
        column={1}
        style={{ marginBottom: 16 }}
        items={[
          {
            key: "status",
            label: "状态",
            children: run ? run.status : loadError ? loadError : "正在读取运行",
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
    </>
  );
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
