"use client";

import { Button, Checkbox, Input, InputNumber, Select, Switch, Typography } from "antd";
import { useState, type ReactNode } from "react";
import { OperatorHelp, PassOutputHelp } from "@/components/OperatorHelp";
import { InputFieldsTable, VariablesTable } from "@/components/RunInputsEditor";
import { SourceEditor } from "@/components/SourceEditor";
import {
  BRANCH_OPS,
  formatEnv,
  operatorLabel,
  parseEnvText,
  rightKind,
  withRightKind,
  type NodeOperator,
  type OperatorConfig,
  type RightKind,
} from "@/lib/dagDefinition";
import type { PlaceholderCatalog, SourceField } from "@/lib/placeholderCatalog";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { passOutputHelp, workdirHint } from "@/lib/operatorHelp";
import type { InputField, TaskVariable } from "@/lib/runInputs";

export function OperatorConfigForm({
  node,
  nodes,
  catalog,
  onChange,
  onInputs,
  onDisplayName,
  onDescription,
  onDelete,
  onCopy,
  onTryRun,
  trying = false,
  tryHint,
  readOnly = false,
  variables,
  onVariables,
  workdirRoot,
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  catalog: PlaceholderCatalog;
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  onInputs: (inputs: InputField[]) => void;
  onDisplayName: (displayName: string) => void;
  onDescription: (description: string) => void;
  onDelete: () => void;
  onCopy?: () => void;
  onTryRun?: () => void;
  trying?: boolean;
  tryHint?: string;
  readOnly?: boolean;
  variables?: TaskVariable[];
  onVariables?: (variables: TaskVariable[]) => void;
  workdirRoot: string | null;
}) {
  const [envText, setEnvText] = useState(() => formatEnv(node.data.config.env));

  function patch(partial: OperatorConfig, passOutput = node.data.passOutput) {
    onChange({ ...node.data.config, ...partial }, passOutput);
  }

  if (node.data.operator === "branch") {
    return (
      <BranchConfig
        node={node}
        nodes={nodes}
        onChange={onChange}
        onInputs={onInputs}
        onDisplayName={onDisplayName}
        onDescription={onDescription}
        onDelete={onDelete}
        onCopy={onCopy}
        onTryRun={onTryRun}
        trying={trying}
        tryHint={tryHint}
        readOnly={readOnly}
      />
    );
  }

  if (node.data.operator === "start") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <NodeHeading id={node.id} operator={node.data.operator} />
        <Fields readOnly={readOnly}>
          <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
          <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
          <OperatorHelp operator={node.data.operator} />
          <InputFieldsTable fields={node.data.inputs ?? []} onChange={onInputs} readOnly={readOnly} />
          {onVariables ? (
            <VariablesTable variables={variables ?? []} onChange={onVariables} readOnly={readOnly} />
          ) : null}
        </Fields>
      </div>
    );
  }

  const config = node.data.config;
  const showEnv = node.data.operator === "bash" || node.data.operator === "python";
  const passOutputText = passOutputHelp(node.data.operator);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <NodeHeading id={node.id} operator={node.data.operator} />
      <NodeActions
        onCopy={onCopy}
        onDelete={onDelete}
        onTryRun={onTryRun}
        trying={trying}
        tryHint={tryHint}
        readOnly={readOnly}
      />
      <Fields readOnly={readOnly}>
        <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
        <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
        <OperatorHelp operator={node.data.operator} />
        {node.data.operator === "ssh" ? (
          <Field label="Host">
            <Input
              value={config.host ?? ""}
              placeholder="Host name or id"
              onChange={(event) => patch({ host: event.target.value })}
            />
          </Field>
        ) : null}
        {node.data.operator === "sql_execute" ? (
          <Field label="Data source">
            <Input
              value={config.data_source ?? ""}
              placeholder="Data source name or id"
              onChange={(event) => patch({ data_source: event.target.value })}
            />
          </Field>
        ) : null}
        {node.data.operator === "timedelta" ? (
          <Field label="Seconds">
            <InputNumber
              min={0}
              style={{ width: "100%" }}
              value={config.seconds}
              onChange={(value) => patch({ seconds: typeof value === "number" ? value : undefined })}
            />
          </Field>
        ) : null}
      </Fields>
      {sourceEditor(sourceField(node.data.operator), {
        nodeId: node.id,
        catalog,
        readOnly,
        command: config.command ?? "",
        code: config.code ?? "",
        sql: config.sql ?? "",
        patch,
      })}
      <Fields readOnly={readOnly}>
        {showEnv ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <Checkbox
              checked={config.keep_working_directory === true}
              onChange={(event) => patch({ keep_working_directory: event.target.checked ? true : undefined })}
            >
              Keep working directory
            </Checkbox>
            {workdirRoot ? (
              <>
                <span style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>Allowed workdir root</span>
                <Typography.Text code style={{ wordBreak: "break-all" }}>
                  {workdirRoot}
                </Typography.Text>
                <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
                  {workdirHint(workdirRoot)}
                </Typography.Paragraph>
              </>
            ) : null}
          </div>
        ) : null}
        <Field label="Timeout (seconds)">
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
          <Field label="Environment">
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
        {passOutputText ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span id={`pass-output-${node.id}`}>Pass output to downstream</span>
            <Switch
              aria-labelledby={`pass-output-${node.id}`}
              checked={node.data.passOutput}
              onChange={(checked) => patch({}, checked)}
            />
          </div>
        ) : null}
        <PassOutputHelp operator={node.data.operator} />
        <InputFieldsTable fields={node.data.inputs ?? []} onChange={onInputs} readOnly={readOnly} />
      </Fields>
    </div>
  );
}

function BranchConfig({
  node,
  nodes,
  onChange,
  onInputs,
  onDisplayName,
  onDescription,
  onDelete,
  onCopy,
  onTryRun,
  trying,
  tryHint,
  readOnly,
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  onInputs: (inputs: InputField[]) => void;
  onDisplayName: (displayName: string) => void;
  onDescription: (description: string) => void;
  onDelete: () => void;
  onCopy?: () => void;
  onTryRun?: () => void;
  trying: boolean;
  tryHint?: string;
  readOnly: boolean;
}) {
  const config = node.data.config;
  const kind = rightKind(config);

  function patch(partial: OperatorConfig) {
    onChange({ ...config, ...partial }, node.data.passOutput);
  }

  const upstream = nodes
    .filter((item) => item.id !== node.id)
    .map((item) => ({
      value: item.id,
      label: `${item.id} (${operatorLabel(item.data.operator)})`,
    }));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <NodeHeading id={node.id} operator={node.data.operator} />
      <NodeActions
        onCopy={onCopy}
        onDelete={onDelete}
        onTryRun={onTryRun}
        trying={trying}
        tryHint={tryHint}
        readOnly={readOnly}
      />
      <Fields readOnly={readOnly}>
        <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
        <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
        <OperatorHelp operator={node.data.operator} />
        <Field label="Left">
          <Select
            showSearch
            style={{ width: "100%" }}
            placeholder="Upstream node"
            value={config.left_node || undefined}
            options={upstream}
            onChange={(value: string) => patch({ left_node: value })}
          />
          <Input
            style={{ marginTop: 8 }}
            value={config.left_field ?? ""}
            placeholder="pass_output field, such as row_count"
            onChange={(event) => patch({ left_field: event.target.value })}
          />
        </Field>
        <Field label="Op">
          <Select
            style={{ width: "100%" }}
            value={config.op ?? "=="}
            options={BRANCH_OPS.map((op) => ({ value: op, label: op }))}
            onChange={(value: (typeof BRANCH_OPS)[number]) => patch({ op: value })}
          />
        </Field>
        <Field label="Right">
          <Select
            style={{ width: "100%" }}
            value={kind}
            options={[
              { value: "number", label: "Number" },
              { value: "string", label: "String" },
              { value: "bool", label: "Bool" },
            ]}
            onChange={(value: RightKind) => patch(withRightKind(config, value))}
          />
          <div style={{ marginTop: 8 }}>{rightControl(kind, config, patch)}</div>
        </Field>
        <InputFieldsTable fields={node.data.inputs ?? []} onChange={onInputs} readOnly={readOnly} />
      </Fields>
    </div>
  );
}

function NodeActions({
  onCopy,
  onDelete,
  onTryRun,
  trying,
  tryHint,
  readOnly,
}: {
  onCopy?: () => void;
  onDelete: () => void;
  onTryRun?: () => void;
  trying: boolean;
  tryHint?: string;
  readOnly: boolean;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {onTryRun ? (
          <Button loading={trying} onClick={onTryRun}>
            Try run
          </Button>
        ) : null}
        {onCopy ? (
          <Button disabled={readOnly} onClick={onCopy}>
            Copy
          </Button>
        ) : null}
        <Button danger disabled={readOnly} onClick={onDelete}>
          Delete
        </Button>
      </div>
      {onTryRun ? (
        <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
          {tryHint ?? "Runs only this operator. The result is stored on a debug run. The start node cannot be a Try run."}
        </Typography.Paragraph>
      ) : null}
    </div>
  );
}

function rightControl(
  kind: RightKind,
  config: OperatorConfig,
  patch: (partial: OperatorConfig) => void,
): ReactNode {
  if (kind === "number") {
    return (
      <InputNumber
        style={{ width: "100%" }}
        value={typeof config.right === "number" ? config.right : undefined}
        onChange={(value) => patch({ right_kind: "number", right: typeof value === "number" ? value : undefined })}
      />
    );
  }
  if (kind === "bool") {
    return (
      <Select
        style={{ width: "100%" }}
        value={config.right === true ? "true" : "false"}
        options={[
          { value: "true", label: "true" },
          { value: "false", label: "false" },
        ]}
        onChange={(value: "true" | "false") => patch({ right_kind: "bool", right: value === "true" })}
      />
    );
  }
  if (kind === "string") {
    return (
      <Input
        value={typeof config.right === "string" ? config.right : ""}
        onChange={(event) => patch({ right_kind: "string", right: event.target.value })}
      />
    );
  }
  const unexpected: never = kind;
  return unexpected;
}

function DisplayNameField({
  value,
  onChange,
}: {
  value: string;
  onChange: (displayName: string) => void;
}) {
  const missing = value.trim() === "";
  return (
    <Field label="Display name">
      <Input
        value={value}
        required
        aria-required
        status={missing ? "error" : undefined}
        placeholder="Required"
        onChange={(event) => onChange(event.target.value)}
      />
      {missing ? (
        <Typography.Paragraph type="danger" style={{ margin: "4px 0 0", fontSize: 12 }}>
          Display name is required.
        </Typography.Paragraph>
      ) : (
        <Typography.Paragraph type="secondary" style={{ margin: "4px 0 0", fontSize: 12 }}>
          Shown on the canvas. The node id does not change.
        </Typography.Paragraph>
      )}
    </Field>
  );
}

function DescriptionField({
  value,
  onChange,
}: {
  value: string;
  onChange: (description: string) => void;
}) {
  return (
    <Field label="Description">
      <Input.TextArea
        value={value}
        autoSize={{ minRows: 2, maxRows: 4 }}
        placeholder="Optional"
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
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

function sourceField(operator: NodeOperator): SourceField | null {
  switch (operator) {
    case "bash":
    case "ssh":
      return "command";
    case "python":
      return "code";
    case "sql_execute":
      return "sql";
    case "start":
    case "branch":
    case "timedelta":
      return null;
    default: {
      const unexpected: never = operator;
      return unexpected;
    }
  }
}

function sourceEditor(
  field: SourceField | null,
  props: {
    nodeId: string;
    catalog: PlaceholderCatalog;
    readOnly: boolean;
    command: string;
    code: string;
    sql: string;
    patch: (partial: OperatorConfig) => void;
  },
): ReactNode {
  switch (field) {
    case "command":
      return (
        <SourceEditor
          key={`${props.nodeId}:command`}
          field="command"
          initialSource={props.command}
          catalog={props.catalog}
          readOnly={props.readOnly}
          onSource={(source) => props.patch({ command: source })}
        />
      );
    case "code":
      return (
        <SourceEditor
          key={`${props.nodeId}:code`}
          field="code"
          initialSource={props.code}
          catalog={props.catalog}
          readOnly={props.readOnly}
          onSource={(source) => props.patch({ code: source })}
        />
      );
    case "sql":
      return (
        <SourceEditor
          key={`${props.nodeId}:sql`}
          field="sql"
          initialSource={props.sql}
          catalog={props.catalog}
          readOnly={props.readOnly}
          onSource={(source) => props.patch({ sql: source })}
        />
      );
    case null:
      return null;
    default: {
      const unexpected: never = field;
      return unexpected;
    }
  }
}

function Fields({ readOnly, children }: { readOnly: boolean; children: ReactNode }) {
  return (
    <div inert={readOnly ? true : undefined} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {children}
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
