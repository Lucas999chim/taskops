"use client";

import { Button, Checkbox, Input, InputNumber, Select, Switch, Typography } from "antd";
import { useId, useState, type ReactNode } from "react";
import { HtmlMessageEditor } from "@/components/HtmlMessageEditor";
import { SourceEditor } from "@/components/SourceEditor";
import {
  matchingConnection,
  type ConnectionLists,
  type NamedConnection,
} from "@/lib/connectionCatalog";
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
import { supportsPassOutput } from "@/lib/operatorHelp";

export function OperatorConfigForm({
  node,
  nodes,
  catalog,
  connections,
  onChange,
  onDisplayName,
  onDescription,
  onDelete,
  onCopy,
  onTryRun,
  trying = false,
  tryHint,
  readOnly = false,
  workdirRoot,
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  catalog: PlaceholderCatalog;
  connections: ConnectionLists;
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  onDisplayName: (displayName: string) => void;
  onDescription: (description: string) => void;
  onDelete: () => void;
  onCopy?: () => void;
  onTryRun?: () => void;
  trying?: boolean;
  tryHint?: string;
  readOnly?: boolean;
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
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <NodeHeading id={node.id} operator={node.data.operator} />
        <Block title="Node">
          <Fields readOnly={readOnly}>
            <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
            <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
          </Fields>
        </Block>
      </div>
    );
  }

  const config = node.data.config;
  const showEnv = node.data.operator === "bash" || node.data.operator === "python";
  const showPass = supportsPassOutput(node.data.operator);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <NodeHeading id={node.id} operator={node.data.operator} />
      <NodeActions
        onCopy={onCopy}
        onDelete={onDelete}
        onTryRun={onTryRun}
        trying={trying}
        tryHint={tryHint}
        readOnly={readOnly}
      />
      <Block title="Node">
        <Fields readOnly={readOnly}>
          <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
          <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
        </Fields>
      </Block>
      <Block title="Operator">
        <Fields readOnly={readOnly}>{operatorFields(node.data.operator, config, patch, connections)}</Fields>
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
      </Block>
      <Block title="Run options">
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
                  <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Allowed workdir root</span>
                  <Typography.Text code style={{ wordBreak: "break-all" }}>
                    {workdirRoot}
                  </Typography.Text>
                </>
              ) : null}
            </div>
          ) : null}
          <Field label="Timeout (seconds)">
            <InputNumber
              min={0.1}
              style={{ width: "100%" }}
              value={config.timeout_seconds}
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
                placeholder="KEY=value"
                onChange={(event) => {
                  const text = event.target.value;
                  setEnvText(text);
                  const env = parseEnvText(text);
                  patch({ env: Object.keys(env).length > 0 ? env : undefined });
                }}
              />
            </Field>
          ) : null}
          {showPass ? (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span id={`pass-output-${node.id}`}>Pass output to downstream</span>
              <Switch
                aria-labelledby={`pass-output-${node.id}`}
                checked={node.data.passOutput}
                onChange={(checked) => patch({}, checked)}
              />
            </div>
          ) : null}
        </Fields>
      </Block>
    </div>
  );
}

function BranchConfig({
  node,
  nodes,
  onChange,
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
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <NodeHeading id={node.id} operator={node.data.operator} />
      <NodeActions
        onCopy={onCopy}
        onDelete={onDelete}
        onTryRun={onTryRun}
        trying={trying}
        tryHint={tryHint}
        readOnly={readOnly}
      />
      <Block title="Node">
        <Fields readOnly={readOnly}>
          <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
          <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
        </Fields>
      </Block>
      <Block title="Operator">
        <Fields readOnly={readOnly}>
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
        </Fields>
      </Block>
    </div>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: 13, lineHeight: "20px", fontWeight: 600, color: "var(--foreground)" }}>{title}</div>
      {children}
    </section>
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
  const errorId = useId();
  const [showError, setShowError] = useState(false);
  const missing = showError && value.trim() === "";
  return (
    <Field label="Display name">
      <Input
        value={value}
        required
        aria-required
        aria-invalid={missing}
        aria-describedby={missing ? errorId : undefined}
        status={missing ? "error" : undefined}
        placeholder="Required"
        onChange={(event) => {
          setShowError(false);
          onChange(event.target.value);
        }}
        onBlur={(event) => {
          if (event.target.value.trim() === "") setShowError(true);
        }}
      />
      {missing ? (
        <Typography.Paragraph id={errorId} type="danger" style={{ margin: "4px 0 0", fontSize: 12 }}>
          Display name is required.
        </Typography.Paragraph>
      ) : null}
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
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

function NodeHeading({ id, operator }: { id: string; operator: OperatorFlowNode["data"]["operator"] }) {
  return (
    <div>
      <div style={{ fontSize: 16, lineHeight: "24px", fontWeight: 600, color: "var(--foreground)" }}>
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
    case "send_email":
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
  connections: ConnectionLists,
): ReactNode {
  switch (operator) {
    case "ssh":
      return (
        <ResourceSelect
          label="Host"
          saved={config.host ?? ""}
          rows={connections.hosts}
          failed={connections.hostsFailed}
          onPick={(id) => patch({ host: id })}
        />
      );
    case "sql_execute":
      return (
        <ResourceSelect
          label="Data source"
          saved={config.data_source ?? ""}
          rows={connections.sources}
          failed={connections.sourcesFailed}
          onPick={(id) => patch({ data_source: id })}
        />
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
      return <ExportFields config={config} patch={patch} connections={connections} />;
    case "http":
      return <HttpFields config={config} patch={patch} connections={connections} />;
    case "sftp":
      return <SftpFields config={config} patch={patch} connections={connections} />;
    case "sftp_sensor":
      return <SensorFields config={config} patch={patch} connections={connections} />;
    case "send_email":
      return <EmailFields config={config} patch={patch} connections={connections} />;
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
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const format: ExportFormat = config.format === "xlsx" ? "xlsx" : "csv";
  return (
    <>
      <ResourceSelect
        label="Data source"
        saved={config.data_source ?? ""}
        rows={connections.sources}
        failed={connections.sourcesFailed}
        onPick={(id) => patch({ data_source: id })}
      />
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
          onChange={(event) => patch({ filename_prefix: event.target.value })}
        />
      </Field>
    </>
  );
}

function HttpFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const headers = config.headers ?? [];
  const source: BodySource = config.body_source === "file" ? "file" : "text";
  return (
    <>
      <ResourceSelect
        label="HTTP connection"
        saved={config.http_connection ?? ""}
        rows={connections.http}
        failed={connections.httpFailed}
        onPick={(id) => patch({ http_connection: id })}
      />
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

function EmailFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  return (
    <>
      <ResourceSelect
        label="SMTP connection"
        saved={config.smtp_connection ?? ""}
        rows={connections.smtp}
        failed={connections.smtpFailed}
        onPick={(id) => patch({ smtp_connection: id })}
      />
      <Field label="To">
        <Input.TextArea
          value={config.to ?? ""}
          autoSize={{ minRows: 2, maxRows: 6 }}
          onChange={(event) => patch({ to: event.target.value })}
        />
        <FieldHint>Required. Separate addresses with commas or new lines.</FieldHint>
      </Field>
      <Field label="Cc">
        <Input.TextArea
          value={config.cc ?? ""}
          autoSize={{ minRows: 2, maxRows: 4 }}
          onChange={(event) => patch({ cc: event.target.value })}
        />
        <FieldHint>Optional. Separate addresses with commas or new lines.</FieldHint>
      </Field>
      <Field label="Bcc">
        <Input.TextArea
          value={config.bcc ?? ""}
          autoSize={{ minRows: 2, maxRows: 4 }}
          onChange={(event) => patch({ bcc: event.target.value })}
        />
        <FieldHint>Optional. Separate addresses with commas or new lines.</FieldHint>
      </Field>
      <Field label="Subject">
        <Input value={config.subject ?? ""} onChange={(event) => patch({ subject: event.target.value })} />
      </Field>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Body</span>
        <HtmlMessageEditor value={config.body_html ?? ""} onChange={(body_html) => patch({ body_html })} />
      </div>
      <Field label="Attachments">
        <Input.TextArea
          value={config.attachments ?? ""}
          autoSize={{ minRows: 2, maxRows: 6 }}
          onChange={(event) => patch({ attachments: event.target.value })}
        />
        <FieldHint>
          One path per line, from the task run directory or an upstream output. This node does not upload files.
        </FieldHint>
      </Field>
    </>
  );
}

function FieldHint({ children }: { children: ReactNode }) {
  return <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{children}</span>;
}

function SftpFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  return (
    <>
      <ResourceSelect
        label="Host"
        saved={config.host ?? ""}
        rows={connections.hosts}
        failed={connections.hostsFailed}
        onPick={(id) => patch({ host: id })}
      />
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
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  return (
    <>
      <ResourceSelect
        label="Host"
        saved={config.host ?? ""}
        rows={connections.hosts}
        failed={connections.hostsFailed}
        onPick={(id) => patch({ host: id })}
      />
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

function ResourceSelect({
  label,
  saved,
  rows,
  failed,
  onPick,
}: {
  label: string;
  saved: string;
  rows: readonly NamedConnection[];
  failed: boolean;
  onPick: (id: string) => void;
}) {
  const current = saved.trim();
  const matched = failed ? null : matchingConnection(current, rows);
  const options = failed
    ? current
      ? [{ value: current, label: current }]
      : []
    : rows.map((row) => ({ value: row.id, label: row.name }));
  if (!failed && current && matched === null && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: current });
  }
  return (
    <Field label={label}>
      <Select
        showSearch
        optionFilterProp="label"
        allowClear
        style={{ width: "100%" }}
        value={matched ? matched.id : current || undefined}
        options={options}
        onChange={(next) => onPick(typeof next === "string" ? next : "")}
      />
    </Field>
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
  return <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{children}</span>;
}
