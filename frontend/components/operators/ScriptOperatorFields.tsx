"use client";

import { Button, Input, InputNumber, Select, Typography } from "@/components/ui/kit";
import { RefreshCw } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Edge } from "@xyflow/react";
import { SourceEditor } from "@/components/SourceEditor";
import { copyText } from "@/lib/clipboard";
import { useOperatorScripts } from "@/lib/operatorScripts";
import {
  BRANCH_OPS,
  rightKind,
  withRightKind,
  type NodeOperator,
  type OperatorConfig,
  type PythonMode,
  type RightKind,
} from "@/lib/dagDefinition";
import { branchValueOptions, type OperatorFlowNode } from "@/lib/dagFlow";
import type { PlaceholderCatalog, SourceField } from "@/lib/placeholderCatalog";
import { Block, Field, FieldError, Fields } from "@/components/operators/OperatorFieldPrimitives";

export function MissingOperatorPanel({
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

export function PythonToolFields({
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
  const {
    rootConfigured,
    scripts,
    truncated: scriptsTruncated,
    loading: scriptsLoading,
    failed: scriptsFailed,
    refresh: refreshScripts,
  } = useOperatorScripts(mode === "file");
  const currentScript = config.script ?? "";
  const scriptOptions = scripts.map((path) => ({ value: path, label: path }));
  const selectedScriptOption = scripts.includes(currentScript) ? currentScript : undefined;
  const scriptsHint = scriptsFailed
    ? "Could not load scripts from PYTHON_SCRIPTS_DIR. You can still type a relative or templated path below."
    : scriptsLoading && scripts.length === 0
      ? "Scanning PYTHON_SCRIPTS_DIR for .py scripts…"
      : !rootConfigured
        ? "PYTHON_SCRIPTS_DIR is not mounted or unreadable. Type a relative or templated path below."
        : scripts.length === 0
          ? "No .py files found in PYTHON_SCRIPTS_DIR. Type a relative or templated path below."
          : scriptsTruncated
            ? `Showing first ${scripts.length} scripts (directory limit reached). Type a path manually if yours is not listed.`
            : "Pick a discovered .py script, or type a relative or templated path below.";

  return (
    <>
      <Field
        label="Execution mode"
        fieldName="mode"
        hint="Inline code runs in an isolated interpreter. Script file runs a .py file from the mounted script folder."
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
            fieldName="script"
            required
            templateable
            hint="Relative to the mounted script root. Example: etl/daily_sync.py. Absolute paths, .., and non-.py files are refused."
          >
            <div className="flex flex-col gap-2" data-testid="script-picker">
              <div className="flex items-center gap-1.5">
                <Select<string>
                  showSearch
                  allowClear
                  optionFilterProp="label"
                  style={{ flex: 1, minWidth: 0 }}
                  aria-label="Discovered script files"
                  placeholder={
                    scriptsLoading
                      ? "Loading scripts…"
                      : scripts.length > 0
                        ? "Search scripts…"
                        : "No scripts found"
                  }
                  disabled={readOnly || (scripts.length === 0 && !selectedScriptOption)}
                  loading={scriptsLoading}
                  value={selectedScriptOption}
                  options={scriptOptions}
                  onChange={(value) => {
                    if (typeof value === "string") {
                      patch({ script: value });
                    } else if (value === undefined && selectedScriptOption !== undefined) {
                      patch({ script: "" });
                    }
                  }}
                />
                <Button
                  aria-label="Refresh scripts"
                  title="Refresh scripts"
                  disabled={readOnly || scriptsLoading}
                  onClick={refreshScripts}
                >
                  <RefreshCw aria-hidden="true" className={scriptsLoading ? "animate-spin" : undefined} />
                </Button>
              </div>
              <Input
                value={currentScript}
                disabled={readOnly}
                data-focus-target="true"
                aria-label="Script file path"
                placeholder="etl/daily_sync.py or jobs/{{ input.script }}.py"
                onChange={(event) => patch({ script: event.target.value })}
              />
              <span className="inspector-hint" data-testid="script-picker-hint">
                {scriptsHint}
              </span>
            </div>
          </Field>
          <Field
            label="Arguments"
            fieldName="args"
            templateable
            hint="One CLI argument per line. Supports {{ var.name }}, {{ input.name }}, and {{ xcom.node.key }}. Upstream shared outputs and downstream ids are also available as environment variables."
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
              when Share output is on. Script file mode reads upstream shared outputs from
              environment variables (see the example below).
            </p>
            <pre style={{ margin: "8px 0", padding: 10, borderRadius: 6, background: "var(--muted, #f4f4f5)", overflowX: "auto", fontSize: 12 }}>
              {`import os, json\nupstream = json.loads(os.environ["TASKOPS_XCOM_JSON"])\n# Downstream node ids: os.environ["TASKOPS_DOWNSTREAM_IDS"]\nprint('XCOM {"rows": 3}')`}
            </pre>
          </>
        )}
      </div>
    </>
  );
}

export function BranchFields({
  node,
  nodes,
  edges = [],
  onChange,
  readOnly,
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  edges?: ReadonlyArray<Pick<Edge, "source" | "target">>;
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  readOnly: boolean;
}) {
  const config = node.data.config;
  const kind = rightKind(config);
  const options = branchValueOptions(node, nodes, edges);
  const selectedId = config.left_node?.trim() ?? "";
  const selectedOption = options.find((option) => option.value === selectedId);
  const selectedUpstream = selectedOption?.upstream === true;
  const selectedNode = nodes.find((item) => item.id === selectedId) ?? null;

  function patch(partial: OperatorConfig) {
    onChange({ ...config, ...partial }, node.data.passOutput);
  }

  const conditionSummary = config.left_field?.trim()
    ? `${config.left_field.trim()} ${config.op ?? "=="} ${
        config.right === undefined ? "?" : String(config.right)
      }`
    : "Unconfigured";

  return (
    <Block
      title="Condition"
      summary={conditionSummary}
      fieldNames={["left_node", "left_field", "op", "right", "branches"]}
    >
      <Fields readOnly={readOnly}>
        <div className="branch-condition">
          <span className="branch-condition__word">If</span>
          <Field
            label="Value from"
            fieldName="left_node"
            required
            hint="Pick an upstream node to read its shared XCom JSON. Upstream nodes are listed first."
          >
            <Select
              showSearch
              style={{ width: "100%" }}
              placeholder="Upstream node"
              value={config.left_node || undefined}
              options={options}
              onChange={(value: string) => patch({ left_node: value })}
            />
            {selectedId && !selectedUpstream ? (
              <span className="inspector-callout" data-testid="branch-not-upstream-hint">
                {readOnly
                  ? "This node is not connected upstream of the branch. Switch back to Draft and connect it upstream so its output is ready before the condition runs."
                  : "Connect this node upstream of the branch so its output is ready before the condition runs."}
              </span>
            ) : null}
            {selectedId &&
            selectedNode &&
            selectedNode.data.operator !== "start" &&
            selectedNode.data.passOutput !== true ? (
              <span className="inspector-callout" data-testid="branch-no-xcom-hint">
                {readOnly
                  ? "This node does not share output yet. Switch back to Draft and turn on 'Share output (XCom)' on that node so this branch can read its value."
                  : "This node does not share output yet. Turn on 'Share output (XCom)' on that node so this branch can read its value."}
              </span>
            ) : null}
          </Field>
          <Field
            label="Output field"
            fieldName="left_field"
            required
            hint="Field to read from the upstream node's shared XCom JSON, such as row_count."
          >
            <Input
              value={config.left_field ?? ""}
              placeholder="Output field, such as row_count"
              onChange={(event) => patch({ left_field: event.target.value })}
            />
          </Field>
          <Field label="Condition" fieldName="op" hint="How the value is compared with the target.">
            <Select
              style={{ width: "100%" }}
              value={config.op ?? "=="}
              options={BRANCH_OPS.map((op) => ({ value: op, label: op }))}
              onChange={(value: (typeof BRANCH_OPS)[number]) => patch({ op: value })}
            />
          </Field>
          <Field
            label="Target type"
            fieldName="right"
            required
            hint="The value type to compare against the upstream value."
          >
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
          </Field>
          <Field
            label="Target"
            hint="The value to compare against the upstream value."
          >
            {rightControl(kind, config, patch)}
          </Field>
        </div>
        <div className="branch-edges-note" data-field="branches" tabIndex={-1}>
          <FieldError fieldName="branches" />
          <p className="inspector-note--muted">
            True follows the green branch; false follows the red branch. Each needs one outgoing
            connection.
          </p>
        </div>
      </Fields>
    </Block>
  );
}

export function rightControl(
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

export function sourceEditor(
  field: SourceField | null,
  props: {
    nodeId: string;
    title?: string;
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
          title={props.title}
          initialSource={props.command}
          catalog={props.catalog}
          readOnly={props.readOnly}
          required
          onSource={(source) => props.patch({ command: source })}
        />
      );
    case "code":
      return (
        <SourceEditor
          key={`${props.nodeId}:code`}
          field="code"
          title={props.title}
          initialSource={props.code}
          catalog={props.catalog}
          readOnly={props.readOnly}
          required
          onSource={(source) => props.patch({ code: source })}
        />
      );
    case "sql":
      return (
        <SourceEditor
          key={`${props.nodeId}:sql`}
          field="sql"
          title={props.title}
          initialSource={props.sql}
          catalog={props.catalog}
          readOnly={props.readOnly}
          required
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
