"use client";

import { useState } from "react";
import { Alert, App, Button, Descriptions, Input, Modal, Switch, Typography } from "antd";
import { PageHeader } from "@/components/PageHeader";

const CLEAR_CONFIRM_TEXT = "我知晓无自动回滚，确认";

export function RunDetailView({ runId }: { runId: string }) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [cascade, setCascade] = useState(true);
  const [confirmText, setConfirmText] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);

  function openClear() {
    setCascade(true);
    setConfirmText("");
    setConfirmError(null);
    setOpen(true);
  }

  function submitClear() {
    if (confirmText !== CLEAR_CONFIRM_TEXT) {
      setConfirmError("确认文案必须完全等于「我知晓无自动回滚，确认」。");
      return;
    }
    setOpen(false);
    message.warning(
      `确认文案已核对。级联下游：${cascade ? "开启" : "关闭"}。状态为 queued 或 running 时会拒绝 Clear；级联执行未实现。`,
    );
  }

  return (
    <>
      <PageHeader
        title={`运行 ${runId}`}
        description="详情还没接运行接口。Clear 只展示规则，不执行级联。"
      />
      <Descriptions
        bordered
        column={1}
        style={{ marginBottom: 16 }}
        items={[
          { key: "status", label: "状态", children: "queued（占位，不是真实运行）" },
          {
            key: "lifecycle",
            label: "生命周期",
            children: "queued → running → success | failed | cancelled",
          },
          {
            key: "attempt",
            label: "Attempt",
            children: "与这次 Run 同步。接口里已经这样做，本页还没读取。",
          },
          {
            key: "log",
            label: "日志路径",
            children: `logs/{dag_id}/${runId}/{attempt_id}.log`,
          },
        ]}
      />
      <Alert
        type="warning"
        showIcon
        title="Clear 规则"
        description="状态为 queued 或 running 时拒绝 Clear。对话框里「级联下游」默认开启，可以关掉。确认文案必须完全是「我知晓无自动回滚，确认」。"
      />
      <Button style={{ marginTop: 12 }} onClick={openClear}>
        Clear
      </Button>
      <Modal
        title="Clear"
        open={open}
        okText="确认"
        cancelText="取消"
        onCancel={() => setOpen(false)}
        onOk={submitClear}
      >
        <Typography.Paragraph>
          queued 和 running 的运行不能 Clear。级联执行还没做，确认后不会改任何运行。
        </Typography.Paragraph>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
          <Switch checked={cascade} onChange={setCascade} aria-label="级联下游" />
          <span>级联下游</span>
        </div>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          默认开启。关掉后只按当前运行处理，不级联到下游。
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
