"use client";

import { Alert, Button, Descriptions } from "antd";
import { PageHeader } from "@/components/PageHeader";

export function RunDetailView({ runId }: { runId: string }) {
  return (
    <>
      <PageHeader title={`运行 ${runId}`} description="状态机、认领和 Clear 都未实现。" />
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
            children: "与这次 Run 同步，当前没有尝试记录",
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
        title="Clear 未开放"
        description="running 中不允许 Clear。默认级联下游。确认文案必须是「我知晓无自动回滚，确认」。"
      />
      <Button disabled style={{ marginTop: 12 }}>
        Clear
      </Button>
    </>
  );
}
