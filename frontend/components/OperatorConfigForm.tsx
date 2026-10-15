"use client";

import { Button, Input, InputNumber, Switch, Typography } from "antd";
import { useState, type ReactNode } from "react";
import { formatEnv, operatorLabel, parseEnvText, type OperatorConfig } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";

export function OperatorConfigForm({
  node,
  onChange,
  onDelete,
  onTryRun,
  trying = false,
  tryHint,
}: {
  node: OperatorFlowNode;
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  onDelete: () => void;
  onTryRun?: () => void;
  trying?: boolean;
  tryHint?: string;
}) {
  const [envText, setEnvText] = useState(() => formatEnv(node.data.config.env));

  function patch(partial: OperatorConfig, passOutput = node.data.passOutput) {
    onChange({ ...node.data.config, ...partial }, passOutput);
  }

  if (node.data.operator === "start") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <NodeHeading id={node.id} operator={node.data.operator} />
        <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
          The graph starts at the start node. Connect it to the first operator. The start node does not run a command and cannot be deleted.
        </Typography.Paragraph>
      </div>
    );
  }

  const config = node.data.config;
  const showEnv = node.data.operator === "bash" || node.data.operator === "python";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <NodeHeading id={node.id} operator={node.data.operator} />
      {node.data.operator === "bash" || node.data.operator === "ssh" ? (
        <Field label="command">
          <Input.TextArea
            value={config.command ?? ""}
            autoSize={{ minRows: 3, maxRows: 8 }}
            onChange={(event) => patch({ command: event.target.value })}
          />
        </Field>
      ) : null}
      {node.data.operator === "python" ? (
        <Field label="code">
          <Input.TextArea
            value={config.code ?? ""}
            autoSize={{ minRows: 5, maxRows: 12 }}
            placeholder="print(1)"
            onChange={(event) => patch({ code: event.target.value })}
          />
        </Field>
      ) : null}
      {node.data.operator === "ssh" ? (
        <Field label="host">
          <Input
            value={config.host ?? ""}
            placeholder="Host name or id"
            onChange={(event) => patch({ host: event.target.value })}
          />
        </Field>
      ) : null}
      {node.data.operator === "sql_execute" ? (
        <>
          <Field label="data_source">
            <Input
              value={config.data_source ?? ""}
              placeholder="Data source name or id"
              onChange={(event) => patch({ data_source: event.target.value })}
            />
          </Field>
          <Field label="sql">
            <Input.TextArea
              value={config.sql ?? ""}
              autoSize={{ minRows: 4, maxRows: 10 }}
              onChange={(event) => patch({ sql: event.target.value })}
            />
          </Field>
        </>
      ) : null}
      {node.data.operator === "timedelta" ? (
        <Field label="seconds">
          <InputNumber
            min={0}
            style={{ width: "100%" }}
            value={config.seconds}
            onChange={(value) => patch({ seconds: typeof value === "number" ? value : undefined })}
          />
        </Field>
      ) : null}
      {showEnv ? (
        <Field label="cwd">
          <Input
            value={config.cwd ?? ""}
            placeholder="Optional"
            onChange={(event) => patch({ cwd: event.target.value })}
          />
        </Field>
      ) : null}
      <Field label="timeout_seconds">
        <InputNumber
          min={0.1}
          style={{ width: "100%" }}
          value={config.timeout_seconds}
          placeholder="Optional"
          onChange={(value) =>
            patch({ timeout_seconds: typeof value === "number" ? value : undefined })
          }
        />
      </Field>
      {showEnv ? (
        <Field label="env">
          <Input.TextArea
            value={envText}
            autoSize={{ minRows: 3, maxRows: 6 }}
            placeholder={"KEY=value\nOptional"}
            onChange={(event) => {
              const text = event.target.value;
              setEnvText(text);
              const env = parseEnvText(text);
              patch({ env: Object.keys(env).length > 0 ? env : undefined });
            }}
          />
        </Field>
      ) : null}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span>pass_output_to_downstream</span>
        <Switch
          checked={node.data.passOutput}
          onChange={(checked) => patch({}, checked)}
        />
      </div>
      <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
        {`Off by default. When on, a successful node collects XCOM {"key":"value"} objects from its log. Direct downstream nodes read them in command, code, and sql with {{ xcom.<node id>.<key> }}.`}
      </Typography.Paragraph>
      {onTryRun ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <Button loading={trying} onClick={onTryRun}>
            Try run
          </Button>
          <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
            {tryHint ?? "Runs only this operator. The result is stored on a debug run. The start node cannot be try-run."}
          </Typography.Paragraph>
        </div>
      ) : null}
      <Button danger onClick={onDelete}>
        Delete node
      </Button>
    </div>
  );
}

function NodeHeading({ id, operator }: { id: string; operator: OperatorFlowNode["data"]["operator"] }) {
  return (
    <div>
      <div style={{ fontSize: 16, lineHeight: "24px", fontWeight: 600, color: "#111827" }}>
        {operatorLabel(operator)}
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 12, lineHeight: "20px" }}>
        {`ID ${id}`}
      </Typography.Text>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{label}</span>
      {children}
    </label>
  );
}
