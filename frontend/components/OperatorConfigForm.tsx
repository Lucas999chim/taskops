"use client";

import {
  Button,
  Input,
  InputNumber,
  Select,
  Typography,
} from "@/components/ui/kit";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Trash2 } from "lucide-react";
import { PluginConfigForm } from "@/components/PluginConfigForm";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import {
  isOperator,
  operatorLabel,
  shortCircuitModeConfig,
  type NodeOperator,
  type OperatorConfig,
} from "@/lib/dagDefinition";
import type { Edge } from "@xyflow/react";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import type {
  PlaceholderCatalog,
  ScopedVariableItem,
} from "@/lib/placeholderCatalog";
import { mergeScopedVariables } from "@/lib/placeholderCatalog";
import { VariablesReferenceBlock } from "@/components/operators/VariablesReferenceBlock";
import type {
  OperatorCatalogEntry,
  OperatorCatalogStatus,
} from "@/lib/operatorCatalog";
import { supportsPassOutput } from "@/lib/operatorHelp";
import { xcomUsageHint } from "@/lib/operatorGuide";
import {
  TRIGGER_RULES,
  triggerRuleDescription,
  triggerRuleOptionLabel,
  type TriggerRule,
} from "@/lib/triggerRule";
import {
  Block,
  Field,
  FieldError,
  FieldGrid,
  Fields,
  InlineToggleField,
  InspectorHeader,
  InspectorTabButton,
  TimeoutSecondsField,
  type InspectorTab,
} from "@/components/operators/OperatorFieldPrimitives";
import {
  InspectorValidationProvider,
  useInspectorValidation,
} from "@/components/operators/NodeValidationContext";
import { TemplateFieldProvider } from "@/components/operators/PlaceholderPicker";
import type { NodeValidationIssue } from "@/lib/nodeValidation";
import {
  BranchFields,
  MissingOperatorPanel,
  PythonToolFields,
  sourceEditor,
} from "@/components/operators/ScriptOperatorFields";
import {
  SELF_GROUPED_OPERATORS,
  editorField,
  operatorFields,
} from "@/components/operators/OperatorFieldDispatch";
import { EnvVarsEditor, rowsFromEnv, validateEnvRows, type EnvRow } from "@/components/operators/EnvVarsEditor";
import { InputFieldsTable, VariablesTable } from "@/components/RunInputsEditor";
import { ShortCircuitFields } from "@/components/operators/ShortCircuitFields";
import { sheetEditors } from "@/components/operators/SqlOperatorFields";
import {
  inputFieldError,
  variableError,
  type InputField,
  type TaskVariable,
} from "@/lib/runInputs";

const CONTROL_OPERATORS = new Set<string>(["start", "branch", "empty"]);

function triggerRuleSummary(rule: TriggerRule): string | null {
  switch (rule) {
    case "all_success":
      return null;
    case "none_failed_min_one_success":
      return "branch join";
    case "all_done":
      return "all done";
  }
}

function timeoutSummary(value: unknown): string {
  if (value === null) return "No limit";
  if (typeof value === "number" && Number.isFinite(value)) return `${value}s`;
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return "Default";
}

export function OperatorConfigForm({
  node,
  nodes,
  edges = [],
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
  onOpenGuide,
  variables = [],
  scopedVariables,
  variablesStatus = "ready",
  onInputsChange,
  onVariablesChange,
  trying = false,
  tryHint,
  readOnly = false,
  workdirRoot,
  downstream = [],
  validationIssues = [],
  validationTriggered = false,
  focusField = null,
  envDraftRows: controlledEnvDraftRows,
  onEnvDraftRowsChange,
}: {
  node: OperatorFlowNode;
  nodes: OperatorFlowNode[];
  edges?: Edge[];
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
  /** Open the operator guide at the current inspector tab, optionally at a section. Works in read-only mode. */
  onOpenGuide?: (tab: InspectorTab, section?: "xcom") => void;
  variables?: TaskVariable[];
  /** Pre-merged Task + Team + Global variables (never containing secret values). */
  scopedVariables?: readonly ScopedVariableItem[];
  variablesStatus?: "loading" | "ready" | "error";
  onInputsChange?: (inputs: InputField[]) => void;
  onVariablesChange?: (variables: TaskVariable[]) => void;
  trying?: boolean;
  tryHint?: string;
  readOnly?: boolean;
  workdirRoot: string | null;
  downstream?: { id: string; label: string }[];
  validationIssues?: readonly NodeValidationIssue[];
  validationTriggered?: boolean;
  focusField?: { nodeId: string; field: string; token: number } | null;
  envDraftRows?: EnvRow[];
  onEnvDraftRowsChange?: (nodeId: string, rows: EnvRow[]) => void;
}) {
  const [tab, setTab] = useState<InspectorTab>("config");
  const [localEnvDraftRows, setLocalEnvDraftRows] = useState<EnvRow[]>(() =>
    rowsFromEnv(node.data.config.env),
  );
  const fallbackEnvRows = useMemo(
    () => rowsFromEnv(node.data.config.env),
    [node.data.config.env],
  );
  const envDraftRows = onEnvDraftRowsChange
    ? (controlledEnvDraftRows ?? fallbackEnvRows)
    : localEnvDraftRows;
  const handleEnvRowsChange = useCallback(
    (nextRows: EnvRow[]) => {
      if (onEnvDraftRowsChange) {
        onEnvDraftRowsChange(node.id, nextRows);
      } else {
        setLocalEnvDraftRows(nextRows);
      }
    },
    [node.id, onEnvDraftRowsChange],
  );
  const formRef = useRef<HTMLDivElement>(null);
  const handledFocusRef = useRef<number | null>(null);
  const focusToken = focusField && focusField.nodeId === node.id ? focusField.token : null;
  const focusFieldName = focusField && focusField.nodeId === node.id ? focusField.field : null;

  useEffect(() => {
    if (focusToken === null || !focusFieldName) return;
    if (handledFocusRef.current === focusToken) return;
    const issue = validationIssues.find((item) => item.field === focusFieldName);
    const targetTab: InspectorTab = issue?.tab ?? "config";
    if (tab !== targetTab) {
      const switchFrame = window.requestAnimationFrame(() => setTab(targetTab));
      return () => window.cancelAnimationFrame(switchFrame);
    }
    let cancelled = false;
    let retryFrame: number | null = null;
    const focusTarget = (allowRetry: boolean) => {
      if (cancelled) return;
      const root = formRef.current ?? document.getElementById("design-inspector");
      if (!root) return;
      const field = root.querySelector<HTMLElement>(
        `[data-field="${focusFieldName.replace(/["\\]/g, "\\$&")}"]`,
      );
      if (field) {
        field.scrollIntoView({ block: "center", inline: "nearest" });
        const focusable = firstFocusTarget(field);
        if (focusable) focusable.focus({ preventScroll: true });
        else field.focus({ preventScroll: true });
        handledFocusRef.current = focusToken;
      } else if (allowRetry) {
        // A collapsible Block may have expanded on this render; retry once.
        retryFrame = window.requestAnimationFrame(() => focusTarget(false));
      } else {
        handledFocusRef.current = focusToken;
      }
    };
    const frame = window.requestAnimationFrame(() => focusTarget(true));
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      if (retryFrame !== null) window.cancelAnimationFrame(retryFrame);
    };
  }, [focusFieldName, focusToken, tab, validationIssues]);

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
  const maxRetries = config.max_retries ?? 0;
  const retryDelaySeconds = config.retry_delay_seconds ?? 0;
  const showEnv =
    operator === "bash" ||
    operator === "python" ||
    operator === "python_branch" ||
    operator === "python_sensor";
  const showPass = supportsPassOutput(operator);
  const xcomHint = showPass ? xcomUsageHint(operator) : null;
  const editor = builtin ? editorField(operator, config) : null;
  const nodeTitle = node.data.displayName?.trim() || operatorLabel(operator);
  const editorNode = editor ? (
    <EditorField field={editor}>
      {sourceEditor(editor, {
        nodeId: node.id,
        title: nodeTitle,
        catalog,
        readOnly,
        command: config.command ?? "",
        code: config.code ?? "",
        sql: config.sql ?? "",
        patch,
      })}
    </EditorField>
  ) : null;
  const sheetEditorsNode =
    operator === "sql_export" && config.format === "xlsx"
      ? sheetEditors({
          nodeId: node.id,
          catalog,
          readOnly,
          sheets: config.sheets ?? [],
          patch,
        })
      : null;

  const startInputs = node.data.inputs ?? [];
  const startInputsSummary =
    startInputs.length === 0
      ? "No inputs"
      : `${startInputs.length} ${startInputs.length === 1 ? "input" : "inputs"}`;
  const startInputsHasError = startInputs.some(
    (_, index) => inputFieldError(startInputs, index) !== null,
  );
  const startVariablesSummary =
    variables.length === 0
      ? "No variables"
      : `${variables.length} ${variables.length === 1 ? "variable" : "variables"}`;
  const startVariablesHasError = variables.some(
    (_, index) => variableError(variables, index) !== null,
  );
  const envHasError = !readOnly && Object.keys(validateEnvRows(envDraftRows)).length > 0;
  const hasConfigErrors =
    !readOnly &&
    (validationIssues.some((issue) => issue.tab === "config") ||
      (operator === "start" && (startInputsHasError || startVariablesHasError)));
  const hasAdvancedErrors =
    !readOnly &&
    (validationIssues.some((issue) => issue.tab === "advanced") || envHasError);
  const envCount = config.env ? Object.keys(config.env).length : 0;
  const hasEnvOrWorkdir = envCount > 0 || config.keep_working_directory === true;
  const providerFocusField =
    focusToken !== null && focusFieldName !== null
      ? { field: focusFieldName, token: focusToken }
      : null;

  const identitySummary = [
    node.data.displayName?.trim() || operatorLabel(operator),
    operator !== "start" ? triggerRuleSummary(triggerRule) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const runLimitsSummary = `${timeoutSummary(config.timeout_seconds)} · ${maxRetries} ${
    maxRetries === 1 ? "retry" : "retries"
  }`;
  const envSummary = [
    envCount > 0 ? `${envCount} ${envCount === 1 ? "var" : "vars"}` : "None",
    config.keep_working_directory === true ? "keep dir" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const outputSummary = node.data.passOutput ? "XCom on" : "XCom off";
  const pluginFieldNames = pluginEntry
    ? Array.from(
        new Set([
          ...pluginEntry.params.map((param) => param.name),
          ...(pluginEntry.kind === "sensor" ? ["poke_interval_seconds", "soft_fail"] : []),
        ]),
      )
    : undefined;
  const operatorBlockFieldNames: readonly string[] | undefined =
    operator === "bash"
      ? ["command"]
      : operator === "ssh"
        ? ["host", "command"]
        : operator === "python" || operator === "python_branch"
          ? ["mode", "script", "args", "code"]
          : operator === "short_circuit"
            ? [
                "mode",
                "upstream_node_id",
                "key",
                "comparator",
                "value",
                "template",
                "data_source",
                "check_mode",
                "sql",
              ]
            : undefined;
  const isSelfGrouped = builtin && SELF_GROUPED_OPERATORS.has(operator);
  const resolvedVariables =
    scopedVariables ?? mergeScopedVariables(variables);

  function patch(partial: OperatorConfig, passOutput = node.data.passOutput) {
    onChange({ ...config, ...partial }, passOutput);
  }

  return (
    <TemplateFieldProvider catalog={catalog} operator={operator} readOnly={readOnly}>
    <InspectorValidationProvider
      issues={validationIssues}
      triggered={validationTriggered}
      readOnly={readOnly}
      config={config}
      focusField={providerFocusField}
    >
    <div className="inspector" ref={formRef}>
      <InspectorHeader
        node={node}
        accentKind={pluginEntry?.kind ?? null}
        onTryRun={onTryRun}
        onOpenGuide={onOpenGuide ? () => onOpenGuide(tab) : undefined}
        trying={trying}
        tryHint={tryHint}
      />
      <div className="inspector-tabs" role="tablist" aria-label="Node settings">
        <InspectorTabButton
          active={tab === "config"}
          hasError={hasConfigErrors}
          onClick={() => setTab("config")}
        >
          Config
        </InspectorTabButton>
        <InspectorTabButton
          active={tab === "advanced"}
          hasError={hasAdvancedErrors}
          onClick={() => setTab("advanced")}
        >
          Advanced
        </InspectorTabButton>
      </div>

      {tab === "config" ? (
        <div key="config" className="inspector-tab-panel" role="tabpanel" aria-label="Config">
          <Block
            key="identity"
            title="Identity"
            summary={identitySummary}
            fieldNames={operator !== "start" ? ["trigger_rule"] : undefined}
          >
            <Fields readOnly={readOnly}>
              {operator !== "start" ? (
                <FieldGrid variant="select">
                  <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
                  <Field
                    label="Trigger rule"
                    fieldName="trigger_rule"
                    hint={triggerRuleDescription(triggerRule)}
                  >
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
                </FieldGrid>
              ) : (
                <DisplayNameField value={node.data.displayName ?? ""} onChange={onDisplayName} />
              )}
              <DescriptionField value={node.data.description ?? ""} onChange={onDescription} />
            </Fields>
          </Block>

          {operator === "start" ? (
            <>
              <Block
                key="run-inputs"
                title="Run Inputs"
                summary={startInputsSummary}
                defaultOpen
                hasError={startInputsHasError}
                testId="start-inputs-block"
              >
                <Fields readOnly={readOnly}>
                  <span className="inspector-hint">
                    Parameters passed into each run of this task.
                  </span>
                  <InputFieldsTable
                    fields={startInputs}
                    onChange={(next) => onInputsChange?.(next)}
                    readOnly={readOnly}
                  />
                </Fields>
              </Block>
              <Block
                key="task-variables"
                title="Task Variables"
                summary={startVariablesSummary}
                defaultOpen={variables.length > 0}
                hasError={startVariablesHasError}
                testId="start-variables-block"
              >
                <Fields readOnly={readOnly}>
                  <span className="inspector-hint">
                    Static key-value pairs available as {"{{ var.name }}"} in this task.
                  </span>
                  <VariablesTable
                    variables={variables}
                    onChange={(next) => onVariablesChange?.(next)}
                    readOnly={readOnly}
                  />
                </Fields>
              </Block>
            </>
          ) : operator === "empty" ? (
            <Typography.Paragraph type="secondary" className="inspector-note">
              The Empty node succeeds inline. Use it as a branch join or a terminal anchor; it
              has no config.
            </Typography.Paragraph>
          ) : operator === "branch" ? (
            <BranchFields
              node={node}
              nodes={nodes}
              edges={edges}
              onChange={onChange}
              readOnly={readOnly}
            />
          ) : pluginEntry ? (
            <Block
              key="plugin"
              title={`Plugin · ${pluginEntry.label}`}
              summary={`${pluginEntry.params.length} ${pluginEntry.params.length === 1 ? "param" : "params"}`}
              fieldNames={pluginFieldNames}
            >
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
          ) : isSelfGrouped ? (
            operatorFields(operator, config, patch, connections, downstream, {
              passOutput: node.data.passOutput,
              onEnablePassOutput: () => patch({}, true),
              readOnly,
              editorNode,
              sheetEditorsNode,
            })
          ) : (
            <Block
              key="operator"
              title={operator === "short_circuit" ? "Condition" : "Operator"}
              summary={
                operator === "python" || operator === "python_branch"
                  ? config.mode === "file"
                    ? config.script?.trim() || "Script file"
                    : "Inline code"
                  : operator === "short_circuit"
                    ? config.mode ?? "xcom"
                    : undefined
              }
              fieldNames={operatorBlockFieldNames}
            >
              <Fields readOnly={readOnly}>
                {operator === "short_circuit" ? (
                  <ShortCircuitFields
                    node={node}
                    nodes={nodes}
                    edges={edges}
                    config={config}
                    patch={patch}
                    onModeChange={(nextMode) =>
                      onChange(shortCircuitModeConfig(config, nextMode), node.data.passOutput)
                    }
                    connections={connections}
                  />
                ) : (
                  operatorFields(operator, config, patch, connections, downstream, {
                    passOutput: node.data.passOutput,
                    onEnablePassOutput: () => patch({}, true),
                    readOnly,
                  })
                )}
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
              {editorNode}
            </Block>
          )}
          {operator !== "start" && operator !== "empty" ? (
            <VariablesReferenceBlock
              operator={operator}
              variables={resolvedVariables}
              status={variablesStatus}
            />
          ) : null}
        </div>
      ) : (
        <div key="advanced" className="inspector-tab-panel" role="tabpanel" aria-label="Advanced">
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
              {operator === "short_circuit" && config.mode !== "sql" ? (
                <Typography.Paragraph type="secondary" className="inspector-note">
                  Short Circuit xcom and template modes run inline. They have no timeout, retries,
                  or environment. Switch to SQL mode for executable run limits.
                </Typography.Paragraph>
              ) : (
                <Block
                  key="run-limits"
                  title="Run limits"
                  summary={runLimitsSummary}
                  defaultOpen
                  fieldNames={[
                    "timeout_seconds",
                    "max_retries",
                    "retry_delay_seconds",
                    "retry_exponential_backoff",
                  ]}
                >
                  <Fields readOnly={readOnly}>
                    <FieldGrid variant="timeout">
                      <TimeoutSecondsField
                        key={node.id}
                        value={config.timeout_seconds}
                        readOnly={readOnly}
                        onChange={(next) => patch({ timeout_seconds: next })}
                      />
                      <Field
                        label="Retries"
                        fieldName="max_retries"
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
                    </FieldGrid>
                    <FieldGrid>
                      <Field
                        label="Retry delay (s)"
                        fieldName="retry_delay_seconds"
                        hint={
                          maxRetries === 0
                            ? "Set the retry count above 0 to enable a retry delay."
                            : "Seconds to wait before each retry. 0 means no wait."
                        }
                      >
                        <InputNumber
                          min={0}
                          max={86400}
                          precision={0}
                          style={{ width: "100%" }}
                          disabled={readOnly || maxRetries === 0}
                          value={config.retry_delay_seconds ?? 0}
                          onChange={(value) =>
                            patch({
                              retry_delay_seconds:
                                typeof value === "number" ? Math.max(0, Math.trunc(value)) : 0,
                            })
                          }
                        />
                      </Field>
                      <div className="flex flex-col justify-end pt-[19px]">
                        <InlineToggleField
                          label="Exp. backoff"
                          fieldName="retry_exponential_backoff"
                          checked={config.retry_exponential_backoff === true}
                          disabled={readOnly || maxRetries === 0 || retryDelaySeconds === 0}
                          onChange={(checked) =>
                            patch({
                              retry_exponential_backoff: checked ? true : undefined,
                            })
                          }
                          hint="Double the wait after each failed attempt, capped by NODE_RETRY_MAX_DELAY_SECONDS (default 3600s)."
                        />
                      </div>
                    </FieldGrid>
                  </Fields>
                </Block>
              )}

              {showEnv ? (
                <Block
                  key="environment"
                  title="Environment"
                  summary={envSummary}
                  defaultOpen={hasEnvOrWorkdir}
                  hasError={envHasError}
                  fieldNames={["env", "keep_working_directory"]}
                >
                  <Fields readOnly={readOnly}>
                    {/* Row-level alerts inside EnvVarsEditor are the single source of truth. */}
                    <Field
                      label="Environment variables"
                      fieldName="env"
                      error={null}
                      hint="Added to the operator process. Paste KEY=value lines into a key field to add multiple rows at once."
                    >
                      <EnvVarsEditor
                        value={config.env}
                        readOnly={readOnly}
                        rows={envDraftRows}
                        onRowsChange={handleEnvRowsChange}
                        onChange={(env) => patch({ env })}
                      />
                    </Field>
                    <InlineToggleField
                      label="Keep working directory"
                      fieldName="keep_working_directory"
                      checked={config.keep_working_directory === true}
                      onChange={(checked) =>
                        patch({
                          keep_working_directory: checked ? true : undefined,
                        })
                      }
                      hint="Reuse the task run folder instead of a fresh per-node directory."
                    />
                    {workdirRoot ? (
                      <span className="inspector-note--muted">
                        Allowed root: <Typography.Text code>{workdirRoot}</Typography.Text>
                      </span>
                    ) : null}
                  </Fields>
                </Block>
              ) : null}

              {showPass ? (
                <Block key="data-handoff" title="Output" summary={outputSummary}>
                  <InlineToggleField
                    label="Share output (XCom)"
                    fieldName="pass_output"
                    checked={node.data.passOutput}
                    ariaLabel="Share output with downstream nodes (XCom)"
                    onChange={(checked) => patch({}, checked)}
                    hint="Downstream nodes can read the JSON this node writes with an XCOM line."
                  />
                  {xcomHint ? (
                    <div
                      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-surface-2/60 p-2"
                      data-testid="inspector-xcom-hint"
                    >
                      {xcomHint.lines.map((line) => (
                        <p
                          key={line}
                          className="m-0 break-words text-[11px] leading-4 text-fg-secondary"
                        >
                          {line}
                        </p>
                      ))}
                      {xcomHint.example ? (
                        <code className="block overflow-x-auto whitespace-pre rounded bg-surface px-2 py-1 font-mono text-[11px] leading-4 text-foreground">
                          {xcomHint.example}
                        </code>
                      ) : null}
                      {onOpenGuide ? (
                        <button
                          type="button"
                          onClick={() => onOpenGuide("advanced", "xcom")}
                          className="self-start rounded text-[11px] font-semibold text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
                        >
                          View XCom guide
                        </button>
                      ) : null}
                    </div>
                  ) : null}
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
            <span className="inspector-note--muted">
              Removes this node and its edges (undoable).
            </span>
          </div>
          <Button size="small" danger disabled={readOnly} onClick={onDelete}>
            <Trash2 aria-hidden="true" />
            Delete node
          </Button>
        </div>
      ) : null}
    </div>
    </InspectorValidationProvider>
    </TemplateFieldProvider>
  );
}

function EditorField({ field, children }: { field: string; children: ReactNode }) {
  const validation = useInspectorValidation();
  return (
    <div
      className="inspector-editor"
      data-field={field}
      onBlurCapture={() => validation?.markTouched(field)}
    >
      {children}
      <FieldError fieldName={field} />
    </div>
  );
}

// Prefer real editable controls (including CodeMirror's contenteditable) over
// buttons, so a field's header actions such as "Expand" never steal focus.
const PRIMARY_FOCUSABLE_SELECTOR =
  'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [role="combobox"]:not([aria-disabled="true"]), .cm-content[tabindex], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
const BUTTON_FOCUSABLE_SELECTOR = "button:not([disabled])";

function firstFocusTarget(field: HTMLElement): HTMLElement | null {
  const preferred = field.querySelector<HTMLElement>("[data-focus-target]:not([disabled])");
  if (preferred) return preferred;
  const isPrimary = (element: HTMLElement) => element.matches(PRIMARY_FOCUSABLE_SELECTOR);
  if (isPrimary(field)) return field;
  const primary = field.querySelector<HTMLElement>(PRIMARY_FOCUSABLE_SELECTOR);
  if (primary) return primary;
  if (field.matches(BUTTON_FOCUSABLE_SELECTOR)) return field;
  return field.querySelector<HTMLElement>(BUTTON_FOCUSABLE_SELECTOR);
}

export function DisplayNameField({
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

export function DescriptionField({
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
        autoSize={{ minRows: 1, maxRows: 3 }}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}
