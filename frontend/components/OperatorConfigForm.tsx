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
  type BodySource,
  type ExportFormat,
  type HeaderPair,
  type HttpMethod,
  type NodeOperator,
  type OperatorConfig,
  type RightKind,
  type SftpDirection,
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
        {operatorFields(node.data.operator, config, patch)}
      </Fields>
      {node.data.operator === "sql_export" && editorField(node.data.operator, config) === "sql" ? (
        <EditorCaption>SQL</EditorCaption>
      ) : null}
      {sourceEditor(editorField(node.data.operator, config), {
        nodeId: node.id,
        catalog,
        readOnly,
        command: config.command ?? "",
        code: config.code ?? "",
        sql: config.sql ?? "",
        patch,
      })}
      {node.data.operator === "sql_export" && config.format === "xlsx"
        ? sheetEditors({
            nodeId: node.id,
            catalog,
            readOnly,
            sheets: config.sheets ?? [],
            patch,
          })
        : null}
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

function editorField(operator: NodeOperator, config: OperatorConfig): SourceField | null {
  if (operator === "sql_export" && config.format === "xlsx") return null;
  return sourceField(operator);
}

function sourceField(operator: NodeOperator): SourceField | null {
  switch (operator) {
    case "bash":
    case "ssh":
      return "command";
    case "python":
      return "code";
    case "sql_execute":
    case "sql_export":
      return "sql";
    case "start":
    case "branch":
    case "timedelta":
    case "http":
    case "sftp":
    case "sftp_sensor":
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

function operatorFields(
  operator: NodeOperator,
  config: OperatorConfig,
  patch: (partial: OperatorConfig) => void,
): ReactNode {
  switch (operator) {
    case "ssh":
      return (
        <Field label="Host">
          <Input
            value={config.host ?? ""}
            placeholder="Host name or id"
            onChange={(event) => patch({ host: event.target.value })}
          />
        </Field>
      );
    case "sql_execute":
      return (
        <Field label="Data source">
          <Input
            value={config.data_source ?? ""}
            placeholder="Data source name or id"
            onChange={(event) => patch({ data_source: event.target.value })}
          />
        </Field>
      );
    case "timedelta":
      return (
        <Field label="Seconds">
          <InputNumber
            min={0}
            style={{ width: "100%" }}
            value={config.seconds}
            onChange={(value) => patch({ seconds: typeof value === "number" ? value : undefined })}
          />
        </Field>
      );
    case "sql_export":
      return <ExportFields config={config} patch={patch} />;
    case "http":
      return <HttpFields config={config} patch={patch} />;
    case "sftp":
      return <SftpFields config={config} patch={patch} />;
    case "sftp_sensor":
      return <SensorFields config={config} patch={patch} />;
    case "bash":
    case "python":
    case "start":
    case "branch":
      return null;
    default: {
      const unexpected: never = operator;
      return unexpected;
    }
  }
}

function ExportFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  const format: ExportFormat = config.format === "xlsx" ? "xlsx" : "csv";
  return (
    <>
      <Field label="Data source">
        <Input
          value={config.data_source ?? ""}
          placeholder="Data source name or id"
          onChange={(event) => patch({ data_source: event.target.value })}
        />
      </Field>
      <Field label="Format">
        <Select<ExportFormat>
          style={{ width: "100%" }}
          value={format}
          options={[
            { value: "csv", label: "csv" },
            { value: "xlsx", label: "xlsx" },
          ]}
          onChange={(value) => {
            if (value === "xlsx" && (config.sheets ?? []).length === 0) {
              patch({ format: value, sheets: [{ name: "", sql: "" }] });
              return;
            }
            patch({ format: value });
          }}
        />
      </Field>
      {format === "csv" ? (
        <Field label="Encoding">
          <Select
            style={{ width: "100%" }}
            value={config.encoding === "utf-8" ? "utf-8" : "utf-8-sig"}
            options={[
              { value: "utf-8-sig", label: "UTF-8 with BOM" },
              { value: "utf-8", label: "UTF-8" },
            ]}
            onChange={(value: "utf-8-sig" | "utf-8") => patch({ encoding: value })}
          />
        </Field>
      ) : (
        <Field label="Sheets">
          <Button
            onClick={() => patch({ sheets: [...(config.sheets ?? []), { name: "", sql: "" }] })}
          >
            Add sheet
          </Button>
        </Field>
      )}
      <Field label="Filename prefix">
        <Input
          value={config.filename_prefix ?? ""}
          placeholder="Optional"
          onChange={(event) => patch({ filename_prefix: event.target.value })}
        />
      </Field>
    </>
  );
}

function HttpFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  const headers = config.headers ?? [];
  const source: BodySource = config.body_source === "file" ? "file" : "text";
  return (
    <>
      <Field label="HTTP connection">
        <Input
          value={config.http_connection ?? ""}
          placeholder="HTTP connection name or id"
          onChange={(event) => patch({ http_connection: event.target.value })}
        />
      </Field>
      <Field label="Method">
        <Select<HttpMethod>
          style={{ width: "100%" }}
          value={config.method ?? "GET"}
          options={["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => ({
            value: method as HttpMethod,
            label: method,
          }))}
          onChange={(value) => patch({ method: value })}
        />
      </Field>
      <Field label="Path">
        <Input value={config.path ?? ""} onChange={(event) => patch({ path: event.target.value })} />
      </Field>
      <Field label="Headers">
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {headers.map((header, index) => (
            <div key={index} style={{ display: "flex", gap: 8 }}>
              <Input
                value={header.name}
                placeholder="Name"
                onChange={(event) => patch({ headers: replaceHeader(headers, index, { name: event.target.value }) })}
              />
              <Input
                value={header.value}
                placeholder="Value"
                onChange={(event) => patch({ headers: replaceHeader(headers, index, { value: event.target.value }) })}
              />
              <Button onClick={() => patch({ headers: headers.filter((_, item) => item !== index) })}>Remove</Button>
            </div>
          ))}
          <Button onClick={() => patch({ headers: [...headers, { name: "", value: "" }] })}>Add header</Button>
        </div>
      </Field>
      <Field label="Body source">
        <Select<BodySource>
          style={{ width: "100%" }}
          value={source}
          options={[
            { value: "text", label: "Text" },
            { value: "file", label: "File" },
          ]}
          onChange={(value) => patch({ body_source: value })}
        />
      </Field>
      {source === "file" ? (
        <Field label="Body file">
          <Input
            value={config.body_file ?? ""}
            placeholder="Run file name"
            onChange={(event) => patch({ body_file: event.target.value })}
          />
        </Field>
      ) : (
        <Field label="Body">
          <Input.TextArea
            value={config.body ?? ""}
            autoSize={{ minRows: 3, maxRows: 8 }}
            onChange={(event) => patch({ body: event.target.value })}
          />
        </Field>
      )}
      <Field label="Expected status codes">
        <Input
          value={config.expected_status ?? "2xx"}
          placeholder="2xx"
          onChange={(event) => patch({ expected_status: event.target.value })}
        />
      </Field>
    </>
  );
}

function SftpFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  return (
    <>
      <Field label="Host">
        <Input
          value={config.host ?? ""}
          placeholder="Host name or id"
          onChange={(event) => patch({ host: event.target.value })}
        />
      </Field>
      <Field label="Direction">
        <Select<SftpDirection>
          style={{ width: "100%" }}
          value={config.direction === "get" ? "get" : "put"}
          options={[
            { value: "put", label: "put" },
            { value: "get", label: "get" },
          ]}
          onChange={(value) => patch({ direction: value })}
        />
      </Field>
      <Field label="Local path">
        <Input
          value={config.local_path ?? ""}
          onChange={(event) => patch({ local_path: event.target.value })}
        />
      </Field>
      <Field label="Remote path">
        <Input
          value={config.remote_path ?? ""}
          onChange={(event) => patch({ remote_path: event.target.value })}
        />
      </Field>
    </>
  );
}

function SensorFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  return (
    <>
      <Field label="Host">
        <Input
          value={config.host ?? ""}
          placeholder="Host name or id"
          onChange={(event) => patch({ host: event.target.value })}
        />
      </Field>
      <Field label="Remote path">
        <Input
          value={config.remote_path ?? ""}
          onChange={(event) => patch({ remote_path: event.target.value })}
        />
      </Field>
      <Field label="Match pattern">
        <Input
          value={config.match_pattern ?? ""}
          placeholder="orders-*.csv"
          onChange={(event) => patch({ match_pattern: event.target.value })}
        />
      </Field>
    </>
  );
}

function replaceHeader(headers: HeaderPair[], index: number, partial: Partial<HeaderPair>): HeaderPair[] {
  return headers.map((header, item) => (item === index ? { ...header, ...partial } : header));
}

function sheetEditors({
  nodeId,
  catalog,
  readOnly,
  sheets,
  patch,
}: {
  nodeId: string;
  catalog: PlaceholderCatalog;
  readOnly: boolean;
  sheets: { name: string; sql: string }[];
  patch: (partial: OperatorConfig) => void;
}): ReactNode {
  return sheets.map((sheet, index) => (
    <div key={`${nodeId}:sheet:${index}`} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Fields readOnly={readOnly}>
        <Field label="Sheet name">
          <Input
            value={sheet.name}
            onChange={(event) =>
              patch({
                sheets: sheets.map((item, itemIndex) =>
                  itemIndex === index ? { ...item, name: event.target.value } : item,
                ),
              })
            }
          />
          {sheets.length > 1 ? (
            <Button
              type="link"
              style={{ paddingInline: 0, alignSelf: "flex-start" }}
              onClick={() => patch({ sheets: sheets.filter((_, itemIndex) => itemIndex !== index) })}
            >
              Remove
            </Button>
          ) : null}
        </Field>
      </Fields>
      <EditorCaption>SQL</EditorCaption>
      <SourceEditor
        key={`${nodeId}:sheet:${index}`}
        field="sql"
        initialSource={sheet.sql}
        catalog={catalog}
        readOnly={readOnly}
        onSource={(source) =>
          patch({
            sheets: sheets.map((item, itemIndex) => (itemIndex === index ? { ...item, sql: source } : item)),
          })
        }
      />
    </div>
  ));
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
      <EditorCaption>{label}</EditorCaption>
      {children}
    </label>
  );
}

function EditorCaption({ children }: { children: string }) {
  return <span style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{children}</span>;
}
