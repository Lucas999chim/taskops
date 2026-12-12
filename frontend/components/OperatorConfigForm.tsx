"use client";

import { Button, Checkbox, Input, InputNumber, Select, Switch, Typography } from "@/components/ui/kit";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import { Trash2, Zap } from "lucide-react";
import { HtmlMessageEditor } from "@/components/HtmlMessageEditor";
import { copyText } from "@/lib/clipboard";
import { SourceEditor } from "@/components/SourceEditor";
import {
  matchingConnection,
  type ConnectionLists,
  type NamedConnection,
} from "@/lib/connectionCatalog";
import {
  BRANCH_OPS,
  formatEnv,
  isOperator,
  MAX_SENSOR_POKE_SECONDS,
  MAX_WAIT_SECONDS,
  operatorLabel,
  parseEnvText,
  rightKind,
  timeoutFieldText,
  timeoutInputValue,
  timeoutSecondsError,
  withRightKind,
  type BodySource,
  type ExportFormat,
  type ExternalMatchMode,
  type ExternalSensorState,
  type HeaderPair,
  type HttpMethod,
  type NodeOperator,
  type OperatorConfig,
  type PythonMode,
  type RightKind,
  type SftpDirection,
  type SqlBranchMode,
  type SqlCheckMode,
  type SqlFetchMode,
  type SqlSensorCondition,
  type WaitMode,
} from "@/lib/dagDefinition";
import type { PlaceholderCatalog, SourceField } from "@/lib/placeholderCatalog";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { supportsPassOutput } from "@/lib/operatorHelp";
import type {
  OperatorCatalogEntry,
  OperatorCatalogStatus,
} from "@/lib/operatorCatalog";
import { PluginConfigForm } from "@/components/PluginConfigForm";
import { operatorAccent } from "@/lib/operatorVisuals";
import {
  TRIGGER_RULES,
  triggerRuleDescription,
  triggerRuleOptionLabel,
  type TriggerRule,
} from "@/lib/triggerRule";

type InspectorTab = "config" | "advanced";

const CONTROL_OPERATORS = new Set<string>(["start", "branch", "empty"]);

export function OperatorConfigForm({
  node,
  nodes,
  catalog,
  connections,
  operatorEntry = null,
  operatorCatalogStatus = "ready",
  onChange,
  onDisplayName,
  onDescription,
  onTriggerRule,
  onDelete,
  onTryRun,
  trying = false,
  tryHint,
  readOnly = false,
  workdirRoot,
  downstream = [],
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  catalog: PlaceholderCatalog;
  connections: ConnectionLists;
  /** Catalog entry for a custom plugin node. Null for built-ins and missing plugins. */
  operatorEntry?: OperatorCatalogEntry | null;
  operatorCatalogStatus?: OperatorCatalogStatus;
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  onDisplayName: (displayName: string) => void;
  onDescription: (description: string) => void;
  onTriggerRule?: (rule: TriggerRule | undefined) => void;
  onDelete: () => void;
  onTryRun?: () => void;
  trying?: boolean;
  tryHint?: string;
  readOnly?: boolean;
  workdirRoot: string | null;
  downstream?: { id: string; label: string }[];
}) {
  const [tab, setTab] = useState<InspectorTab>("config");
  const [envText, setEnvText] = useState(() => formatEnv(node.data.config.env));

  const config = node.data.config;
  const operator = node.data.operator;
  const builtin = operator === "start" || isOperator(operator);
  const pluginEntry = builtin ? null : operatorEntry;
  const missing = !builtin && pluginEntry === null && operatorCatalogStatus === "ready";
  const catalogUnavailable =
    !builtin && pluginEntry === null && operatorCatalogStatus === "failed";
  const loadingSchema =
    !builtin && pluginEntry === null && operatorCatalogStatus === "loading";
  const triggerRule: TriggerRule = node.data.triggerRule ?? "all_success";
  const isControl = CONTROL_OPERATORS.has(operator);
  const showEnv =
    operator === "bash" ||
    operator === "python" ||
    operator === "python_branch" ||
    operator === "python_sensor";
  const showPass = supportsPassOutput(operator);
  const editor = builtin ? editorField(operator, config) : null;

  function patch(partial: OperatorConfig, passOutput = node.data.passOutput) {
    onChange({ ...config, ...partial }, passOutput);
  }

  return (
    <div className="inspector">
      <InspectorHeader
        node={node}
        onTryRun={onTryRun}
        trying={trying}
        tryHint={tryHint}
      />
      <div className="inspector-tabs" role="tablist" aria-label="Node settings">
        <InspectorTabButton active={tab === "config"} onClick={() => setTab("config")}>
          Config
        </InspectorTabButton>
        <InspectorTabButton active={tab === "advanced"} onClick={() => setTab("advanced")}>
          Advanced
        </InspectorTabButton>
      </div>

      {tab === "config" ? (
        <div className="inspector-tab-panel" role="tabpanel" aria-label="Config">
          <Block title="Node">
            <Fields readOnly={readOnly}>
              <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
              <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
            </Fields>
          </Block>

          {operator !== "start" ? (
            <Block title="Trigger rule">
              <Fields readOnly={readOnly}>
                <Field label="Trigger rule" hint={triggerRuleDescription(triggerRule)}>
                  <Select<TriggerRule>
                    style={{ width: "100%" }}
                    value={triggerRule}
                    disabled={readOnly}
                    aria-label="Trigger rule"
                    options={TRIGGER_RULES.map((rule) => ({
                      value: rule,
                      label: triggerRuleOptionLabel(rule),
                    }))}
                    onChange={(value: TriggerRule) =>
                      onTriggerRule?.(value === "all_success" ? undefined : value)
                    }
                  />
                </Field>
              </Fields>
            </Block>
          ) : null}

          {operator === "start" ? (
            <Typography.Paragraph type="secondary" className="inspector-note">
              The Start node supplies the task inputs and opens every run.
            </Typography.Paragraph>
          ) : operator === "empty" ? (
            <Typography.Paragraph type="secondary" className="inspector-note">
              The Empty node succeeds inline. Use it as a branch join or a terminal anchor; it
              has no config.
            </Typography.Paragraph>
          ) : operator === "branch" ? (
            <BranchFields node={node} nodes={nodes} onChange={onChange} readOnly={readOnly} />
          ) : pluginEntry ? (
            <Block title={`Plugin · ${pluginEntry.label}`}>
              <Fields readOnly={readOnly}>
                <PluginConfigForm
                  entry={pluginEntry}
                  config={config}
                  connections={connections}
                  readOnly={readOnly}
                  downstream={downstream}
                  onChange={(next) => onChange(next, node.data.passOutput)}
                />
              </Fields>
            </Block>
          ) : missing || catalogUnavailable || loadingSchema ? (
            <MissingOperatorPanel
              node={node}
              missing={missing}
              loading={loadingSchema}
            />
          ) : (
            <Block title="Operator">
              <Fields readOnly={readOnly}>
                {operatorFields(operator, config, patch, connections, downstream)}
                {operator === "python" || operator === "python_branch" ? (
                  <PythonToolFields
                    operator={operator as NodeOperator}
                    config={config}
                    patch={patch}
                    readOnly={readOnly}
                    downstream={downstream}
                  />
                ) : null}
              </Fields>
              {editor ? (
                <div className="inspector-editor">
                  {sourceEditor(editor, {
                    nodeId: node.id,
                    catalog,
                    readOnly,
                    command: config.command ?? "",
                    code: config.code ?? "",
                    sql: config.sql ?? "",
                    patch,
                  })}
                </div>
              ) : null}
              {operator === "sql_export" && config.format === "xlsx"
                ? sheetEditors({
                    nodeId: node.id,
                    catalog,
                    readOnly,
                    sheets: config.sheets ?? [],
                    patch,
                  })
                : null}
            </Block>
          )}
        </div>
      ) : (
        <div className="inspector-tab-panel" role="tabpanel" aria-label="Advanced">
          {!builtin && pluginEntry === null ? (
            <Typography.Paragraph type="secondary" className="inspector-note">
              No editable advanced settings: this node&apos;s plugin is not available.
            </Typography.Paragraph>
          ) : isControl ? (
            <Typography.Paragraph type="secondary" className="inspector-note">
              {operatorLabel(operator)} runs inline. It has no timeout, retries, environment, or
              XCom output.
            </Typography.Paragraph>
          ) : (
            <>
              <Block title="Run limits">
                <Fields readOnly={readOnly}>
                  <TimeoutSecondsField
                    key={node.id}
                    value={config.timeout_seconds}
                    readOnly={readOnly}
                    onChange={(next) =>
                      patch({ timeout_seconds: next as unknown as number })
                    }
                  />
                  <Field
                    label="Retries"
                    hint="Automatic retries after a transient failure. 0 to 5."
                  >
                    <InputNumber
                      min={0}
                      max={5}
                      precision={0}
                      style={{ width: "100%" }}
                      value={config.max_retries ?? 0}
                      onChange={(value) =>
                        patch({ max_retries: typeof value === "number" ? value : 0 })
                      }
                    />
                  </Field>
                </Fields>
              </Block>

              {showEnv ? (
                <Block title="Environment">
                  <Fields readOnly={readOnly}>
                    <Field
                      label="Environment variables"
                      hint="One KEY=value per line. These are added to the operator process."
                    >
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
                    <div className="inspector-checkbox">
                      <Checkbox
                        checked={config.keep_working_directory === true}
                        onChange={(event) =>
                          patch({
                            keep_working_directory: event.target.checked ? true : undefined,
                          })
                        }
                      >
                        Keep working directory
                      </Checkbox>
                      <span className="inspector-hint">
                        Reuse the task run folder instead of a fresh per-node directory.
                      </span>
                      {workdirRoot ? (
                        <span className="inspector-hint">
                          Allowed root: <Typography.Text code>{workdirRoot}</Typography.Text>
                        </span>
                      ) : null}
                    </div>
                  </Fields>
                </Block>
              ) : null}

              {showPass ? (
                <Block title="Data hand-off">
                  <div className="inspector-switch-row">
                    <div>
                      <span id={`pass-output-${node.id}`} className="inspector-switch-label">
                        Share output with downstream nodes (XCom)
                      </span>
                      <span className="inspector-hint">
                        Downstream nodes can read the JSON this node writes with an XCOM line.
                      </span>
                    </div>
                    <Switch
                      aria-labelledby={`pass-output-${node.id}`}
                      checked={node.data.passOutput}
                      onChange={(checked) => patch({}, checked)}
                    />
                  </div>
                </Block>
              ) : null}
            </>
          )}
        </div>
      )}

      {operator !== "start" ? (
        <div className="inspector-danger">
          <div>
            <span className="inspector-danger__title">Danger zone</span>
            <span className="inspector-hint">
              Deleting this node also removes its connections. This cannot be undone except with
              Undo.
            </span>
          </div>
          <Button danger disabled={readOnly} onClick={onDelete}>
            <Trash2 aria-hidden="true" />
            Delete node
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function MissingOperatorPanel({
  node,
  missing,
  loading,
}: {
  node: OperatorFlowNode;
  missing: boolean;
  loading: boolean;
}) {
  const title = loading
    ? "Loading plugin…"
    : missing
      ? "Missing plugin"
      : "Plugin catalog unavailable";
  return (
    <Block title="Operator">
      <div className="inspector-missing" data-testid="missing-operator-panel">
        <span className="inspector-missing__badge">{title}</span>
        <p className="inspector-hint">
          Operator <code>{node.data.operator}</code>{" "}
          {missing
            ? "is not loaded. The saved node is shown read-only so no data is lost."
            : loading
              ? "is not a built-in operator. Waiting for the plugin catalog."
              : "could not be resolved because the plugin catalog is unavailable."}
        </p>
        {!loading ? (
          <pre
            className="inspector-missing__config"
            aria-label="Saved operator config"
          >
            {JSON.stringify(node.data.config, null, 2)}
          </pre>
        ) : null}
        <p className="inspector-hint">
          Delete this node from the Danger zone below when it is no longer needed.
        </p>
      </div>
    </Block>
  );
}

function InspectorHeader({
  node,
  onTryRun,
  trying,
  tryHint,
}: {
  node: OperatorFlowNode;
  onTryRun?: () => void;
  trying: boolean;
  tryHint?: string;
}) {
  const accent = operatorAccent(node.data.operator);
  return (
    <div className="inspector-header">
      <div className="inspector-header__title">
        <span className="inspector-header__stripe" style={{ background: accent }} aria-hidden="true" />
        <div>
          <div className="inspector-header__name">{operatorLabel(node.data.operator)}</div>
          <span className="inspector-header__id">{`ID ${node.id}`}</span>
        </div>
      </div>
      <div className="inspector-header__actions">
        {onTryRun ? (
          <Button type="primary" ghost loading={trying} onClick={onTryRun}>
            <Zap aria-hidden="true" />
            Test this node
          </Button>
        ) : null}
      </div>
      {onTryRun && tryHint ? <p className="inspector-hint inspector-header__hint">{tryHint}</p> : null}
    </div>
  );
}

function InspectorTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className={`inspector-tab${active ? " is-active" : ""}`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function PythonToolFields({
  operator,
  config,
  patch,
  readOnly,
  downstream,
}: {
  operator: NodeOperator;
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  readOnly: boolean;
  downstream: { id: string; label: string }[];
}) {
  const mode: PythonMode = config.mode === "file" ? "file" : "inline";
  const [argsText, setArgsText] = useState(() => (config.args ?? []).join("\n"));
  const isBranch = operator === "python_branch";

  return (
    <>
      <Field
        label="Execution mode"
        hint="Inline code runs in an isolated interpreter. Script file runs a .py file mounted under PYTHON_SCRIPTS_DIR."
      >
        <Select<PythonMode>
          style={{ width: "100%" }}
          value={mode}
          disabled={readOnly}
          options={[
            { value: "inline", label: "Inline code" },
            { value: "file", label: "Script file" },
          ]}
          onChange={(value) => patch({ mode: value })}
        />
      </Field>
      {mode === "file" ? (
        <>
          <Field
            label="Script file"
            hint="Relative to the mounted script root. Example: etl/daily_sync.py. Absolute paths, .., and non-.py files are refused."
          >
            <Input
              value={config.script ?? ""}
              disabled={readOnly}
              placeholder="etl/daily_sync.py"
              onChange={(event) => patch({ script: event.target.value })}
            />
          </Field>
          <Field
            label="Arguments"
            hint="One CLI argument per line. Supports {{ var.name }}, {{ input.name }}, and {{ xcom.node.key }}. Upstream XCom JSON and downstream ids are also injected as TASKOPS_XCOM_JSON / TASKOPS_DOWNSTREAM_IDS."
          >
            <Input.TextArea
              value={argsText}
              disabled={readOnly}
              autoSize={{ minRows: 2, maxRows: 6 }}
              placeholder={"2026-12-06\n--verbose"}
              onChange={(event) => {
                const text = event.target.value;
                setArgsText(text);
                const args = text.split("\n").filter((line) => line.trim() !== "");
                patch({ args: args.length > 0 ? args : undefined });
              }}
            />
          </Field>
        </>
      ) : null}
      <div className="inspector-note">
        {isBranch ? (
          <>
            <p style={{ marginTop: 0 }}>
              Prints one <Typography.Text code>BRANCH</Typography.Text> line to choose direct
              downstream nodes. A JSON string selects one, a list selects several in parallel, and
              an empty list skips them all.
            </p>
            <pre style={{ margin: "8px 0", padding: 10, borderRadius: 6, background: "var(--muted, #f4f4f5)", overflowX: "auto", fontSize: 12 }}>
              {`print('BRANCH "load_users"')\nprint('BRANCH ["load_a", "load_b"]')\nprint('BRANCH []')`}
            </pre>
            <p style={{ marginBottom: 4 }}>
              Direct downstream ids you can copy:
            </p>
            {downstream.length === 0 ? (
              <span className="inspector-hint">
                Connect this node to at least one downstream node first.
              </span>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                {downstream.map((item) => (
                  <Button
                    key={item.id}
                    onClick={() => void copyText(item.id)}
                    aria-label={`Copy ${item.id}`}
                  >
                    <Typography.Text code>{item.id}</Typography.Text>
                    <span className="inspector-hint">{item.label}</span>
                  </Button>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <p style={{ marginTop: 0 }}>
              Inline code can print <Typography.Text code>{'XCOM {"key": "value"}'}</Typography.Text>{" "}
              when Share output is on. Script file mode reads upstream values from{" "}
              <Typography.Text code>TASKOPS_XCOM_JSON</Typography.Text>.
            </p>
            <pre style={{ margin: "8px 0", padding: 10, borderRadius: 6, background: "var(--muted, #f4f4f5)", overflowX: "auto", fontSize: 12 }}>
              {`import os, json\nupstream = json.loads(os.environ["TASKOPS_XCOM_JSON"])\nprint('XCOM {"rows": 3}')`}
            </pre>
          </>
        )}
      </div>
    </>
  );
}

function BranchFields({
  node,
  nodes,
  onChange,
  readOnly,
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  readOnly: boolean;
}) {
  const config = node.data.config;
  const kind = rightKind(config);
  const upstream = nodes
    .filter((item) => item.id !== node.id)
    .map((item) => ({
      value: item.id,
      label: `${item.data.displayName?.trim() || item.id} (${operatorLabel(item.data.operator)})`,
    }));

  function patch(partial: OperatorConfig) {
    onChange({ ...config, ...partial }, node.data.passOutput);
  }

  return (
    <Block title="Condition">
      <div className="branch-condition" inert={readOnly ? true : undefined}>
        <span className="branch-condition__word">If</span>
        <Field
          label="Value from"
          hint="Pick an upstream node, then the output field to read from its shared XCom JSON."
        >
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
            placeholder="Output field, such as row_count"
            onChange={(event) => patch({ left_field: event.target.value })}
          />
        </Field>
        <Field label="Condition" hint="How the value is compared with the target.">
          <Select
            style={{ width: "100%" }}
            value={config.op ?? "=="}
            options={BRANCH_OPS.map((op) => ({ value: op, label: op }))}
            onChange={(value: (typeof BRANCH_OPS)[number]) => patch({ op: value })}
          />
        </Field>
        <Field label="Target" hint="The value to compare against the upstream value.">
          <Select<RightKind>
            style={{ width: "100%" }}
            value={kind}
            options={[
              { value: "number", label: "Number" },
              { value: "string", label: "Text" },
              { value: "bool", label: "True / false" },
            ]}
            onChange={(value) => patch(withRightKind(config, value))}
          />
          <div style={{ marginTop: 8 }}>{rightControl(kind, config, patch)}</div>
        </Field>
      </div>
      <p className="inspector-hint">
        When the condition is true the run follows the true branch; otherwise it follows the false
        branch. Each branch needs one outgoing connection.
      </p>
    </Block>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="inspector-block">
      <div className="inspector-block__title">{title}</div>
      {children}
    </section>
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
        onChange={(value) =>
          patch({ right_kind: "number", right: typeof value === "number" ? value : undefined })
        }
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
  return (
    <Field
      label="Node label"
      hint="Optional display name; defaults to the operator type."
    >
      <Input
        value={value}
        placeholder="Defaults to operator type"
        onChange={(event) => onChange(event.target.value)}
      />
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
    <Field label="Description" hint="Optional note shown on hover in a run.">
      <Input.TextArea
        value={value}
        autoSize={{ minRows: 2, maxRows: 4 }}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

function editorField(operator: string, config: OperatorConfig): SourceField | null {
  if (!isOperator(operator)) return null;
  if (operator === "sql_export" && config.format === "xlsx") return null;
  if ((operator === "python" || operator === "python_branch") && config.mode === "file") {
    return null;
  }
  return sourceField(operator);
}

function sourceField(operator: NodeOperator): SourceField | null {
  switch (operator) {
    case "bash":
    case "ssh":
      return "command";
    case "python":
    case "python_branch":
    case "python_sensor":
      return "code";
    case "sql_execute":
    case "sql_check":
    case "sql_branch":
    case "sql_export":
    case "sql_sensor":
      return "sql";
    case "start":
    case "branch":
    case "empty":
    case "timedelta":
    case "http":
    case "sftp":
    case "sftp_sensor":
    case "external_task_sensor":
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
  operator: string,
  config: OperatorConfig,
  patch: (partial: OperatorConfig) => void,
  connections: ConnectionLists,
  downstream: { id: string; label: string }[],
): ReactNode {
  switch (operator as NodeOperator) {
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
      return <SqlExecuteFields config={config} patch={patch} connections={connections} />;
    case "sql_check":
      return <SqlCheckFields config={config} patch={patch} connections={connections} />;
    case "sql_branch":
      return (
        <SqlBranchFields
          config={config}
          patch={patch}
          connections={connections}
          downstream={downstream}
        />
      );
    case "timedelta":
      return <WaitFields config={config} patch={patch} />;
    case "sql_export":
      return <ExportFields config={config} patch={patch} connections={connections} />;
    case "http":
      return <HttpFields config={config} patch={patch} connections={connections} />;
    case "sftp":
      return <SftpFields config={config} patch={patch} connections={connections} />;
    case "sftp_sensor":
      return <SensorFields config={config} patch={patch} connections={connections} />;
    case "sql_sensor":
      return <SqlSensorFields config={config} patch={patch} connections={connections} />;
    case "python_sensor":
      return <PythonSensorFields config={config} patch={patch} />;
    case "external_task_sensor":
      return <ExternalTaskSensorFields config={config} patch={patch} />;
    case "send_email":
      return <EmailFields config={config} patch={patch} connections={connections} />;
    case "bash":
    case "python":
    case "python_branch":
    case "start":
    case "branch":
    default:
      return null;
  }
}

function SqlExecuteFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const fetchMode: SqlFetchMode =
    config.fetch_mode === "scalar" || config.fetch_mode === "first_row"
      ? config.fetch_mode
      : "none";
  return (
    <>
      <ResourceSelect
        label="Data source"
        saved={config.data_source ?? ""}
        rows={connections.sources}
        failed={connections.sourcesFailed}
        onPick={(id) => patch({ data_source: id })}
      />
      <Field
        label="Publish result"
        hint="Off by default. Scalar stores the first column; First row stores a JSON object. Values still follow the normal XCom size and safety limits."
      >
        <Select<SqlFetchMode>
          style={{ width: "100%" }}
          value={fetchMode}
          options={[
            { value: "none", label: "Do not publish" },
            { value: "scalar", label: "Scalar (first row, first column)" },
            { value: "first_row", label: "First row (JSON object)" },
          ]}
          onChange={(value) =>
            patch({ fetch_mode: value === "none" ? undefined : value })
          }
        />
      </Field>
      <div className="inspector-checkbox">
        <Checkbox
          checked={config.allow_multi_statement === true}
          disabled={config.autocommit === true}
          onChange={(event) => {
            const checked = event.target.checked;
            patch(
              checked
                ? { allow_multi_statement: true, autocommit: undefined }
                : { allow_multi_statement: undefined },
            );
          }}
        >
          Allow multiple statements
        </Checkbox>
        <span className="inspector-hint">
          Runs every scanned statement in one transaction and commits once at the end. Any error
          rolls the whole batch back. Autocommit is unavailable with this option because it would
          commit each statement separately.
        </span>
      </div>
      <div className="inspector-checkbox">
        <Checkbox
          checked={config.autocommit === true}
          disabled={config.allow_multi_statement === true}
          onChange={(event) => {
            const checked = event.target.checked;
            patch(
              checked
                ? { autocommit: true, allow_multi_statement: undefined }
                : { autocommit: undefined },
            );
          }}
        >
          Autocommit
        </Checkbox>
        <span className="inspector-hint">
          Needed for DDL that cannot run inside a transaction, such as VACUUM or CREATE INDEX
          CONCURRENTLY. Each statement commits immediately, so it cannot be combined with
          multi-statement. Off keeps the normal commit.
        </span>
      </div>
    </>
  );
}

function SqlCheckFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const mode: SqlCheckMode = config.check_mode === "row_exists" ? "row_exists" : "truthy";
  return (
    <>
      <ResourceSelect
        label="Data source"
        saved={config.data_source ?? ""}
        rows={connections.sources}
        failed={connections.sourcesFailed}
        onPick={(id) => patch({ data_source: id })}
      />
      <Field
        label="Check mode"
        hint="Truthy needs a first row whose values are all truthy. Row exists needs at least one row."
      >
        <Select<SqlCheckMode>
          style={{ width: "100%" }}
          value={mode}
          options={[
            { value: "truthy", label: "Truthy first row" },
            { value: "row_exists", label: "At least one row" },
          ]}
          onChange={(value) =>
            patch({ check_mode: value === "truthy" ? undefined : value })
          }
        />
      </Field>
    </>
  );
}

function SqlBranchFields({
  config,
  patch,
  connections,
  downstream,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
  downstream: { id: string; label: string }[];
}) {
  const mode: SqlBranchMode = config.mode === "node_id" ? "node_id" : "boolean";
  return (
    <>
      <ResourceSelect
        label="Data source"
        saved={config.data_source ?? ""}
        rows={connections.sources}
        failed={connections.sourcesFailed}
        onPick={(id) => patch({ data_source: id })}
      />
      <Field
        label="Branch mode"
        hint="Boolean reads the first column as true/false and follows the matching labeled edge. Node id keeps every returned value that names a direct downstream node."
      >
        <Select<SqlBranchMode>
          style={{ width: "100%" }}
          value={mode}
          options={[
            { value: "boolean", label: "Boolean (true / false edges)" },
            { value: "node_id", label: "Node ids (direct downstream)" },
          ]}
          onChange={(value) =>
            patch({ mode: value === "boolean" ? undefined : value })
          }
        />
      </Field>
      {mode === "node_id" ? (
        <div className="inspector-note">
          <p style={{ marginTop: 0 }}>
            Every first-column value must be a direct downstream id. No rows skips every child.
            Duplicate ids keep their first position.
          </p>
          <p style={{ marginBottom: 4 }}>Direct downstream ids you can copy:</p>
          {downstream.length === 0 ? (
            <span className="inspector-hint">
              Connect this node to at least one downstream node first.
            </span>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
              {downstream.map((item) => (
                <Button
                  key={item.id}
                  onClick={() => void copyText(item.id)}
                  aria-label={`Copy ${item.id}`}
                >
                  <Typography.Text code>{item.id}</Typography.Text>
                  <span className="inspector-hint">{item.label}</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <span className="inspector-hint">
          Label the two outgoing edges true and false; the selected label runs and the other is
          cancelled.
        </span>
      )}
    </>
  );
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
      <Field label="Format" hint="CSV writes one table. Excel writes one worksheet per query.">
        <Select<ExportFormat>
          style={{ width: "100%" }}
          value={format}
          options={[
            { value: "csv", label: "CSV" },
            { value: "xlsx", label: "Excel (XLSX)" },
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
        <Field
          label="Encoding"
          hint="UTF-8 with BOM opens correctly in Excel for non-ASCII text."
        >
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
        <Field label="Sheets" hint="Each sheet runs its own SQL and becomes one worksheet.">
          <Button
            onClick={() => patch({ sheets: [...(config.sheets ?? []), { name: "", sql: "" }] })}
          >
            Add sheet
          </Button>
        </Field>
      )}
      <Field
        label="File name prefix"
        hint="Saved in the run working directory for downstream nodes. A timestamp is added to each file."
      >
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
      <Field label="Method" hint="HTTP verb sent to the connection's Base URL plus Path.">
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
      <Field
        label="Path"
        hint="Appended to the connection's Base URL, for example /v1/orders."
      >
        <Input value={config.path ?? ""} onChange={(event) => patch({ path: event.target.value })} />
      </Field>
      <Field
        label="Headers"
        hint="Extra request headers. Values support {{...}} placeholders."
      >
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
      <Field
        label="Body source"
        hint="Send inline text, or a file that already exists in the run folder."
      >
        <Select<BodySource>
          style={{ width: "100%" }}
          value={source}
          options={[
            { value: "text", label: "Inline text" },
            { value: "file", label: "Run file" },
          ]}
          onChange={(value) => patch({ body_source: value })}
        />
      </Field>
      {source === "file" ? (
        <Field label="Body file" hint="File name inside the task run folder.">
          <Input
            value={config.body_file ?? ""}
            placeholder="payload.json"
            onChange={(event) => patch({ body_file: event.target.value })}
          />
        </Field>
      ) : (
        <Field
          label="Body"
          hint="Request body. Supports {{...}} placeholders from upstream output."
        >
          <Input.TextArea
            value={config.body ?? ""}
            autoSize={{ minRows: 3, maxRows: 8 }}
            onChange={(event) => patch({ body: event.target.value })}
          />
        </Field>
      )}
      <Field label="Expected status codes" hint="For example 2xx or 200,204.">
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
      <Field label="To" hint="Required. Separate addresses with commas or new lines.">
        <Input.TextArea
          value={config.to ?? ""}
          autoSize={{ minRows: 2, maxRows: 6 }}
          onChange={(event) => patch({ to: event.target.value })}
        />
      </Field>
      <Field label="Cc" hint="Optional. Separate addresses with commas or new lines.">
        <Input.TextArea
          value={config.cc ?? ""}
          autoSize={{ minRows: 2, maxRows: 4 }}
          onChange={(event) => patch({ cc: event.target.value })}
        />
      </Field>
      <Field label="Bcc" hint="Optional. Separate addresses with commas or new lines.">
        <Input.TextArea
          value={config.bcc ?? ""}
          autoSize={{ minRows: 2, maxRows: 4 }}
          onChange={(event) => patch({ bcc: event.target.value })}
        />
      </Field>
      <Field label="Subject" hint="Supports {{...}} placeholders.">
        <Input value={config.subject ?? ""} onChange={(event) => patch({ subject: event.target.value })} />
      </Field>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span className="inspector-label">Body</span>
        <HtmlMessageEditor value={config.body_html ?? ""} onChange={(body_html) => patch({ body_html })} />
        <span className="inspector-hint">
          HTML email body. Supports {"{{...}}"} placeholders from upstream output.
        </span>
      </div>
      <Field
        label="Attachments"
        hint="One path per line, from the run working directory or an upstream output. This node does not upload local files."
      >
        <Input.TextArea
          value={config.attachments ?? ""}
          autoSize={{ minRows: 2, maxRows: 6 }}
          onChange={(event) => patch({ attachments: event.target.value })}
        />
      </Field>
    </>
  );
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
      <Field
        label="Direction"
        hint="Upload sends a local file to the server. Download fetches a remote file into the run folder."
      >
        <Select<SftpDirection>
          style={{ width: "100%" }}
          value={config.direction === "get" ? "get" : "put"}
          options={[
            { value: "put", label: "Upload (Local → Remote)" },
            { value: "get", label: "Download (Remote → Local)" },
          ]}
          onChange={(value) => patch({ direction: value })}
        />
      </Field>
      <Field label="Local path" hint="Relative to the run working directory.">
        <Input
          value={config.local_path ?? ""}
          onChange={(event) => patch({ local_path: event.target.value })}
        />
      </Field>
      <Field label="Remote path" hint="Full path on the remote server.">
        <Input
          value={config.remote_path ?? ""}
          onChange={(event) => patch({ remote_path: event.target.value })}
        />
      </Field>
    </>
  );
}

function WaitFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  const mode: WaitMode =
    config.mode === "relative_schedule" || config.mode === "target_time"
      ? config.mode
      : "duration";
  return (
    <>
      <Field
        label="Mode"
        hint="Duration counts from the node's first start. Schedule-relative counts from the run's scheduled time. Target time waits for one instant."
      >
        <Select<WaitMode>
          style={{ width: "100%" }}
          value={mode}
          aria-label="Wait mode"
          options={[
            { value: "duration", label: "Duration" },
            { value: "relative_schedule", label: "After scheduled time" },
            { value: "target_time", label: "Specific time" },
          ]}
          onChange={(value) => patch({ mode: value })}
        />
      </Field>
      {mode === "duration" ? (
        <Field
          label="Wait (seconds)"
          hint="The first start begins the countdown; a reschedule wake never restarts it."
        >
          <InputNumber
            min={0}
            max={MAX_WAIT_SECONDS}
            style={{ width: "100%" }}
            value={config.seconds}
            onChange={(value) =>
              patch({ seconds: typeof value === "number" ? value : undefined })
            }
          />
        </Field>
      ) : null}
      {mode === "relative_schedule" ? (
        <Field
          label="Offset (seconds)"
          hint="Waits until the scheduled time plus this offset. A manual run uses its created time."
        >
          <InputNumber
            min={0}
            max={MAX_WAIT_SECONDS}
            style={{ width: "100%" }}
            value={config.offset_seconds}
            onChange={(value) =>
              patch({ offset_seconds: typeof value === "number" ? value : undefined })
            }
          />
        </Field>
      ) : null}
      {mode === "target_time" ? (
        <>
          <Field
            label="Target time"
            hint="ISO-8601, for example 2026-12-11T09:30:00, or a template such as {{ var.release_at }}."
          >
            <Input
              value={config.target_time ?? ""}
              placeholder="2026-12-11T09:30:00"
              onChange={(event) => patch({ target_time: event.target.value })}
            />
          </Field>
          <Field
            label="Time zone"
            hint="IANA zone used when the target time has no offset. Defaults to UTC."
          >
            <Input
              value={config.timezone ?? ""}
              placeholder="UTC"
              onChange={(event) => patch({ timezone: event.target.value })}
            />
          </Field>
        </>
      ) : null}
      <Field
        label="Soft fail on timeout"
        hint="Mark the attempt cancelled instead of failed when timeout_seconds is reached, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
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
  const pokeInterval = config.poke_interval_seconds ?? 30;
  const requireStable = config.require_stable ?? true;
  const softFail = config.soft_fail === true;
  return (
    <>
      <ResourceSelect
        label="Host"
        saved={config.host ?? ""}
        rows={connections.hosts}
        failed={connections.hostsFailed}
        onPick={(id) => patch({ host: id })}
      />
      <Field
        label="Remote path"
        hint="Directory on the remote server that the sensor polls for new files."
      >
        <Input
          value={config.remote_path ?? ""}
          onChange={(event) => patch({ remote_path: event.target.value })}
        />
      </Field>
      <Field
        label="Match pattern"
        hint="The node waits until a matching file appears, for example orders-*.csv."
      >
        <Input
          value={config.match_pattern ?? ""}
          placeholder="orders-*.csv"
          onChange={(event) => patch({ match_pattern: event.target.value })}
        />
      </Field>
      <Field
        label="Check every (seconds)"
        hint="Each wake opens one short SFTP connection, checks once, then closes it. Minimum 5; default 30."
      >
        <InputNumber
          min={5}
          max={MAX_SENSOR_POKE_SECONDS}
          style={{ width: "100%" }}
          value={config.poke_interval_seconds ?? 30}
          onChange={(value) =>
            patch({
              poke_interval_seconds:
                typeof value === "number" ? value : undefined,
            })
          }
        />
      </Field>
      <Field
        label="Require stable size"
        hint="Wait for two matching listings with the same file sizes, so a half-written file is not accepted."
      >
        <Switch
          checked={requireStable}
          onChange={(checked) => patch({ require_stable: checked })}
        />
      </Field>
      <Field
        label="Soft fail on timeout"
        hint="Mark the attempt cancelled instead of failed, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={softFail}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {`Current check interval: ${pokeInterval}s`}
      </Typography.Text>
    </>
  );
}

function SqlSensorFields({
  config,
  patch,
  connections,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  connections: ConnectionLists;
}) {
  const condition: SqlSensorCondition =
    config.success_condition === "row_exists" ? "row_exists" : "truthy";
  return (
    <>
      <ResourceSelect
        label="Data source"
        saved={config.data_source ?? ""}
        rows={connections.sources}
        failed={connections.sourcesFailed}
        onPick={(id) => patch({ data_source: id })}
      />
      <Field
        label="Success condition"
        hint="Truthy checks the first column of the first row. Row exists accepts any result with at least one row."
      >
        <Select<SqlSensorCondition>
          style={{ width: "100%" }}
          value={condition}
          options={[
            { value: "truthy", label: "First column is truthy" },
            { value: "row_exists", label: "At least one row" },
          ]}
          onChange={(value) => patch({ success_condition: value })}
        />
      </Field>
      <Field
        label="Check every (seconds)"
        hint="Each wake opens one short database connection, runs the query once, then closes it. Minimum 5; default 30."
      >
        <InputNumber
          min={5}
          max={MAX_SENSOR_POKE_SECONDS}
          style={{ width: "100%" }}
          value={config.poke_interval_seconds ?? 30}
          onChange={(value) =>
            patch({
              poke_interval_seconds:
                typeof value === "number" ? value : undefined,
            })
          }
        />
      </Field>
      <div className="inspector-checkbox">
        <Checkbox
          checked={config.fail_on_empty === true}
          onChange={(event) => patch({ fail_on_empty: event.target.checked })}
        >
          Fail on empty result
        </Checkbox>
        <span className="inspector-hint">
          A zero-row result fails immediately instead of waking again. The same
          query would return the same empty result until the data changes.
        </span>
      </div>
      <Field
        label="Soft fail on timeout"
        hint="Mark the attempt cancelled instead of failed, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
    </>
  );
}

type TaskChoice = { id: number; name: string };
type NodeChoice = { id: string; label: string };

const SENSOR_STATE_OPTIONS: { value: ExternalSensorState; label: string }[] = [
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "rescheduled", label: "Rescheduled" },
  { value: "success", label: "Succeeded" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

function PythonSensorFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  return (
    <>
      <div className="inspector-note">
        <p style={{ marginTop: 0 }}>
          Runs the snippet once per wake. A truthy result succeeds; a falsy result or{" "}
          <code>None</code> parks the node until the next check. Define{" "}
          <code>poke(context)</code>, or end the snippet with the value to test.
        </p>
      </div>
      <Field
        label="Check every (seconds)"
        hint="Each wake runs one isolated Python process, checks once, then releases its worker slot. Minimum 5; default 30."
      >
        <InputNumber
          min={5}
          max={MAX_SENSOR_POKE_SECONDS}
          style={{ width: "100%" }}
          value={config.poke_interval_seconds ?? 30}
          onChange={(value) =>
            patch({
              poke_interval_seconds:
                typeof value === "number" ? value : undefined,
            })
          }
        />
      </Field>
      <Field
        label="Soft fail on timeout"
        hint="Mark the attempt cancelled instead of failed, so none_failed_min_one_success can continue."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
        />
      </Field>
    </>
  );
}

function ExternalTaskSensorFields({
  config,
  patch,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
}) {
  const listId = useId();
  const [tasks, setTasks] = useState<TaskChoice[]>([]);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [nodeState, setNodeState] = useState<{
    target: string;
    items: NodeChoice[];
    failed: boolean;
  }>({ target: "", items: [], failed: false });
  const mode: ExternalMatchMode =
    config.match_mode === "latest_within_window" || config.match_mode === "exact_run_id"
      ? config.match_mode
      : "aligned_schedule";
  const targetId = config.external_dag_id?.trim() ?? "";

  useEffect(() => {
    let alive = true;
    apiFetch("/dags")
      .then(async (response) => {
        if (!response.ok) throw new Error("tasks");
        const rows = (await response.json()) as unknown;
        if (!Array.isArray(rows)) throw new Error("tasks");
        const next: TaskChoice[] = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const item = row as { id?: unknown; name?: unknown };
          if (typeof item.id === "number" && typeof item.name === "string") {
            next.push({ id: item.id, name: item.name });
          }
        }
        if (alive) setTasks(next);
      })
      .catch(() => {
        if (alive) setTasksFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!/^[1-9][0-9]*$/.test(targetId)) return;
    let alive = true;
    apiFetch(`/dags/${targetId}/versions`)
      .then(async (response) => {
        if (!response.ok) throw new Error("versions");
        const rows = (await response.json()) as unknown;
        if (!Array.isArray(rows) || rows.length === 0) {
          if (alive) setNodeState({ target: targetId, items: [], failed: false });
          return;
        }
        const newest = rows[0] as { definition?: unknown };
        const definition =
          newest && typeof newest === "object"
            ? (newest.definition as { nodes?: unknown } | undefined)
            : undefined;
        if (!definition || !Array.isArray(definition.nodes)) {
          if (alive) setNodeState({ target: targetId, items: [], failed: false });
          return;
        }
        const next: NodeChoice[] = [];
        for (const node of definition.nodes) {
          if (!node || typeof node !== "object") continue;
          const item = node as { id?: unknown; display_name?: unknown; operator?: unknown };
          if (typeof item.id !== "string" || item.id === "") continue;
          const label =
            typeof item.display_name === "string" && item.display_name.trim() !== ""
              ? item.display_name
              : item.id;
          next.push({
            id: item.id,
            label:
              typeof item.operator === "string" && item.operator !== ""
                ? `${label} (${item.operator})`
                : label,
          });
        }
        if (alive) setNodeState({ target: targetId, items: next, failed: false });
      })
      .catch(() => {
        if (alive) setNodeState({ target: targetId, items: [], failed: true });
      });
    return () => {
      alive = false;
    };
  }, [targetId]);

  const nodes = nodeState.target === targetId ? nodeState.items : [];
  const nodesFailed = nodeState.target === targetId ? nodeState.failed : false;

  const taskOptions = tasks.map((task) => ({
    value: String(task.id),
    label: `#${task.id} ${task.name}`,
  }));
  if (targetId && !taskOptions.some((option) => option.value === targetId)) {
    taskOptions.unshift({ value: targetId, label: `#${targetId}` });
  }
  const nodeId = config.external_node_id?.trim() ?? "";
  const allowed = config.allowed_states ?? ["success"];
  const failedStates = config.failed_states ?? ["failed", "cancelled"];
  return (
    <>
      <Field
        label="Target task"
        hint={
          tasksFailed
            ? "Tasks could not be loaded. Enter the numeric task id in the field below."
            : "Only tasks you can read are listed."
        }
      >
        <Select
          showSearch
          optionFilterProp="label"
          allowClear
          style={{ width: "100%" }}
          value={targetId || undefined}
          options={taskOptions}
          onChange={(next) =>
            patch({
              external_dag_id: typeof next === "string" ? next : "",
            })
          }
        />
      </Field>
      <Field
        label="Or task id"
        hint="A numeric id is accepted when the task is not in the list."
      >
        <Input
          value={config.external_dag_id ?? ""}
          placeholder="42"
          onChange={(event) => patch({ external_dag_id: event.target.value })}
        />
      </Field>
      <Field
        label="Match mode"
        hint="Aligned matches a target run near this run's schedule. Window matches the newest run in a time range. Exact matches one run id."
      >
        <Select<ExternalMatchMode>
          style={{ width: "100%" }}
          value={mode}
          options={[
            { value: "aligned_schedule", label: "Aligned with this run's schedule" },
            { value: "latest_within_window", label: "Latest within a window" },
            { value: "exact_run_id", label: "Exact run id" },
          ]}
          onChange={(value) => patch({ match_mode: value })}
        />
      </Field>
      {mode === "aligned_schedule" ? (
        <>
          <Field
            label="Offset (seconds)"
            hint="Added to this run's scheduled time (or creation time for a manual run). Negative values look into the past."
          >
            <InputNumber
              min={-MAX_WAIT_SECONDS}
              max={MAX_WAIT_SECONDS}
              style={{ width: "100%" }}
              value={config.offset_seconds ?? 0}
              onChange={(value) =>
                patch({ offset_seconds: typeof value === "number" ? value : undefined })
              }
            />
          </Field>
          <Field
            label="Tolerance (seconds)"
            hint="How far the target run's time may differ from that point. Default 300."
          >
            <InputNumber
              min={0}
              max={MAX_SENSOR_POKE_SECONDS}
              style={{ width: "100%" }}
              value={config.tolerance_seconds ?? 300}
              onChange={(value) =>
                patch({
                  tolerance_seconds:
                    typeof value === "number" ? value : undefined,
                })
              }
            />
          </Field>
        </>
      ) : null}
      {mode === "latest_within_window" ? (
        <Field
          label="Window (seconds)"
          hint="The sensor accepts the newest formal run created within this many seconds. Range 60 to 31536000; default 86400."
        >
          <InputNumber
            min={60}
            max={MAX_WAIT_SECONDS}
            style={{ width: "100%" }}
            value={config.window_seconds ?? 86400}
            onChange={(value) =>
              patch({ window_seconds: typeof value === "number" ? value : undefined })
            }
          />
        </Field>
      ) : null}
      {mode === "exact_run_id" ? (
        <Field
          label="Run id"
          hint="A numeric run id or a template such as {{ xcom.upstream.run_id }}."
        >
          <Input
            value={config.external_run_id ?? ""}
            placeholder="{{ xcom.upstream.run_id }}"
            onChange={(event) => patch({ external_run_id: event.target.value })}
          />
        </Field>
      ) : null}
      <Field
        label="Node id (optional)"
        hint="Blank waits for the whole run. A node id waits for that node's current attempt instead."
      >
        <>
          <Input
            list={listId}
            value={config.external_node_id ?? ""}
            placeholder="extract"
            onChange={(event) => patch({ external_node_id: event.target.value })}
          />
          <datalist id={listId}>
            {nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {node.label}
              </option>
            ))}
          </datalist>
        </>
      </Field>
      {nodesFailed ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          Target nodes could not be loaded; type the node id directly.
        </Typography.Text>
      ) : nodeId && nodes.length > 0 && !nodes.some((node) => node.id === nodeId) ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {`Node ${nodeId} is not in the target task's latest version.`}
        </Typography.Text>
      ) : null}
      <Field
        label="Success states"
        hint="The sensor succeeds when the target is in any of these states."
      >
        <Select<ExternalSensorState>
          mode="multiple"
          style={{ width: "100%" }}
          value={allowed}
          options={SENSOR_STATE_OPTIONS}
          onChange={(next) =>
            patch({
              allowed_states: Array.isArray(next)
                ? (next as ExternalSensorState[])
                : allowed,
            })
          }
        />
      </Field>
      <Field
        label="Fail-fast states"
        hint="A target in any of these states fails this attempt immediately."
      >
        <Select<ExternalSensorState>
          mode="multiple"
          style={{ width: "100%" }}
          value={failedStates}
          options={SENSOR_STATE_OPTIONS}
          onChange={(next) =>
            patch({
              failed_states: Array.isArray(next)
                ? (next as ExternalSensorState[])
                : failedStates,
            })
          }
        />
      </Field>
      <Field
        label="Check every (seconds)"
        hint="Each wake reads the TaskOps tables once. Minimum 5; default 30."
      >
        <InputNumber
          min={5}
          max={MAX_SENSOR_POKE_SECONDS}
          style={{ width: "100%" }}
          value={config.poke_interval_seconds ?? 30}
          onChange={(value) =>
            patch({
              poke_interval_seconds:
                typeof value === "number" ? value : undefined,
            })
          }
        />
      </Field>
      <Field
        label="Soft fail on timeout"
        hint="Mark the attempt cancelled instead of failed when timeout_seconds is reached."
      >
        <Switch
          checked={config.soft_fail === true}
          onChange={(checked) => patch({ soft_fail: checked })}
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
    <div key={`${nodeId}:sheet:${index}`} className="inspector-sheet">
      <Fields readOnly={readOnly}>
        <Field label="Sheet name" hint="Worksheet name shown in the Excel file.">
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
      <span className="inspector-label">SQL</span>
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
    <div inert={readOnly ? true : undefined} className="inspector-fields">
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
  const hint = failed
    ? "Saved connections could not be loaded. Check the Connections page."
    : options.length === 0
      ? "No connections yet. Add one on the Connections page."
      : undefined;
  return (
    <Field label={label} hint={hint}>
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

function TimeoutSecondsField({
  value,
  readOnly,
  onChange,
}: {
  value: unknown;
  readOnly: boolean;
  onChange: (value: number | string | undefined) => void;
}) {
  const [text, setText] = useState(() => timeoutFieldText(value));
  const stored = useRef<unknown>(value);

  useEffect(() => {
    if (stored.current !== value) {
      stored.current = value;
      setText(timeoutFieldText(value));
    }
  }, [value]);

  const error = timeoutSecondsError(value);

  function commit(nextText: string) {
    setText(nextText);
    const parsed = timeoutInputValue(nextText);
    stored.current = parsed.value;
    onChange(parsed.value);
  }

  function normalize() {
    const parsed = timeoutInputValue(text);
    if (parsed.error === null) {
      setText(parsed.value === undefined ? "" : String(parsed.value));
    }
  }

  return (
    <Field
      label="Timeout (seconds)"
      hint="Leave empty for no limit. Maximum 86400 seconds (24 hours)."
      error={
        error ? (
          <>
            {error}
            <span className="inspector-error__raw">
              Current value: <code>{text}</code>
            </span>
          </>
        ) : undefined
      }
    >
      <div className="inspector-inline">
        <Input
          type="text"
          inputMode="decimal"
          className="inspector-inline__control"
          aria-label="Timeout (seconds)"
          status={error ? "error" : undefined}
          value={text}
          disabled={readOnly}
          onChange={(event) => commit(event.target.value)}
          onBlur={normalize}
        />
        <Button
          size="small"
          htmlType="button"
          disabled={readOnly || value === undefined}
          onClick={() => commit("")}
        >
          Clear
        </Button>
      </div>
    </Field>
  );
}

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="inspector-field">
      <span className="inspector-label">{label}</span>
      {children}
      {error ? <span className="inspector-error" role="alert">{error}</span> : null}
      {hint ? <span className="inspector-hint">{hint}</span> : null}
    </label>
  );
}
