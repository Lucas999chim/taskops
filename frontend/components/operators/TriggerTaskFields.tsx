"use client";

import { useEffect, useMemo, useState } from "react";
import { Button, Input, InputNumber, Select } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import {
  MAX_TRIGGER_POKE_SECONDS,
  MIN_TRIGGER_POKE_SECONDS,
  type OperatorConfig,
  type TriggerOnConflict,
} from "@/lib/dagDefinition";
import {
  externalTaskOptions,
  isNumericTaskId,
  type ExternalTaskChoice,
} from "@/lib/externalTaskSensor";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import {
  applyTargetDefaults,
  extractStartInputs,
  formatDefaultHint,
  formatTriggerInputsText,
  formatValuePreview,
  hasMissingDefaults,
  isTemplateString,
  parseArrayOrTemplate,
  parseNumberOrTemplate,
  parseTriggerInputs,
  type TargetInputField,
} from "@/lib/triggerTaskInputs";
import {
  Block,
  Field,
  FieldGrid,
  FieldHelpTip,
  Fields,
  InlineToggleField,
} from "@/components/operators/OperatorFieldPrimitives";

type TargetSchemaState =
  | { status: "idle"; targetId: string; fields: TargetInputField[] }
  | { status: "loading"; targetId: string; fields: TargetInputField[] }
  | { status: "ready"; targetId: string; fields: TargetInputField[] }
  | { status: "no_active_version"; targetId: string; fields: TargetInputField[] }
  | { status: "error"; targetId: string; fields: TargetInputField[] };

const SCHEMA_TTL_MS = 60_000;
const EMPTY_FIELDS: TargetInputField[] = [];

export function TriggerTaskFields({
  config,
  patch,
  readOnly = false,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  readOnly?: boolean;
}) {
  const [tasks, setTasks] = useState<ExternalTaskChoice[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksFailed, setTasksFailed] = useState(false);
  const [taskQuery, setTaskQuery] = useState("");
  const [rawModeOverride, setRawModeOverride] = useState<boolean | null>(null);
  const [templateFieldOverrides, setTemplateFieldOverrides] = useState<Record<string, boolean>>({});
  const [schema, setSchema] = useState<TargetSchemaState>({
    status: "idle",
    targetId: "",
    fields: [],
  });

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    apiFetch("/dags", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("tasks");
        const rows = (await response.json()) as unknown;
        if (!Array.isArray(rows)) throw new Error("tasks");
        const next: ExternalTaskChoice[] = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const item = row as { id?: unknown; name?: unknown };
          if (typeof item.id === "number" && typeof item.name === "string") {
            next.push({ id: item.id, name: item.name });
          }
        }
        if (alive) {
          setTasks(next);
          setTasksLoaded(true);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || !alive) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setTasksFailed(true);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, []);

  const targetId = config.target_dag_id?.trim() ?? "";
  const isNumericTarget = isNumericTaskId(targetId);

  useEffect(() => {
    if (!isNumericTarget) return;

    const controller = new AbortController();
    const epoch = getQueryCacheEpoch();
    let alive = true;
    const detailCacheKey = `task-detail:${targetId}`;

    async function loadSchema() {
      const cachedDetail = getQueryCache<{ active_version_id?: number | null }>(detailCacheKey);
      let activeVersionId: number | null | undefined = cachedDetail?.active_version_id;

      if (cachedDetail === undefined) {
        const detailResp = await apiFetch(`/dags/${targetId}`, { signal: controller.signal });
        if (!detailResp.ok) {
          invalidateQueryCacheForStatus(detailCacheKey, detailResp.status);
          if (alive && !controller.signal.aborted) {
            setSchema({ status: "error", targetId, fields: EMPTY_FIELDS });
          }
          return;
        }
        const detailBody = (await detailResp.json()) as unknown;
        if (!detailBody || typeof detailBody !== "object" || Array.isArray(detailBody)) {
          if (alive && !controller.signal.aborted) {
            setSchema({ status: "error", targetId, fields: EMPTY_FIELDS });
          }
          return;
        }
        setQueryCache(detailCacheKey, detailBody, { ttlMs: SCHEMA_TTL_MS, epoch });
        activeVersionId = (detailBody as { active_version_id?: unknown }).active_version_id as
          | number
          | null
          | undefined;
      }

      if (typeof activeVersionId !== "number" || !Number.isInteger(activeVersionId) || activeVersionId <= 0) {
        if (alive && !controller.signal.aborted) {
          setSchema({ status: "no_active_version", targetId, fields: EMPTY_FIELDS });
        }
        return;
      }

      const schemaCacheKey = `task-schema:${targetId}:${activeVersionId}`;
      const cachedFields = getQueryCache<TargetInputField[]>(schemaCacheKey);
      if (cachedFields !== undefined) {
        if (alive && !controller.signal.aborted) {
          setSchema({ status: "ready", targetId, fields: cachedFields });
        }
        return;
      }

      const versionResp = await apiFetch(`/dags/${targetId}/versions/${activeVersionId}`, {
        signal: controller.signal,
      });
      if (!versionResp.ok) {
        invalidateQueryCacheForStatus(schemaCacheKey, versionResp.status);
        if (alive && !controller.signal.aborted) {
          setSchema({ status: "error", targetId, fields: EMPTY_FIELDS });
        }
        return;
      }
      const versionBody = (await versionResp.json()) as unknown;
      if (!versionBody || typeof versionBody !== "object" || Array.isArray(versionBody)) {
        if (alive && !controller.signal.aborted) {
          setSchema({ status: "error", targetId, fields: EMPTY_FIELDS });
        }
        return;
      }
      const fields = extractStartInputs((versionBody as { definition?: unknown }).definition);
      setQueryCache(schemaCacheKey, fields, { ttlMs: SCHEMA_TTL_MS, epoch });
      if (alive && !controller.signal.aborted) {
        setSchema({ status: "ready", targetId, fields });
      }
    }

    void loadSchema().catch((error: unknown) => {
      if (controller.signal.aborted || !alive) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      setSchema({ status: "error", targetId, fields: EMPTY_FIELDS });
    });

    return () => {
      alive = false;
      controller.abort();
    };
  }, [isNumericTarget, targetId]);

  const parsedInputs = useMemo(() => parseTriggerInputs(config.inputs), [config.inputs]);
  const currentFields = useMemo(
    () => (isNumericTarget && schema.targetId === targetId ? schema.fields : EMPTY_FIELDS),
    [isNumericTarget, schema.fields, schema.targetId, targetId],
  );
  const currentStatus = isNumericTarget
    ? schema.targetId === targetId
      ? schema.status
      : "loading"
    : "idle";
  const schemaNames = useMemo(() => new Set(currentFields.map((field) => field.name)), [currentFields]);
  const extraKeys = useMemo(() => {
    if (parsedInputs.kind === "raw") return [];
    return Object.keys(parsedInputs.values).filter((key) => !schemaNames.has(key));
  }, [parsedInputs, schemaNames]);

  const canShowStructured =
    isNumericTarget &&
    currentStatus === "ready" &&
    currentFields.length > 0 &&
    parsedInputs.kind !== "raw";
  const showStructured = canShowStructured && rawModeOverride !== true;
  const inputsText = formatTriggerInputsText(config.inputs);

  function commitObject(nextValues: Record<string, unknown>) {
    patch({ inputs: Object.keys(nextValues).length > 0 ? nextValues : undefined });
  }

  function updateParam(name: string, value: unknown) {
    if (parsedInputs.kind === "raw") return;
    const next: Record<string, unknown> = { ...parsedInputs.values };
    if (value === undefined) {
      delete next[name];
    } else {
      next[name] = value;
    }
    commitObject(next);
  }

  function removeExtraKey(name: string) {
    if (parsedInputs.kind === "raw") return;
    const next: Record<string, unknown> = { ...parsedInputs.values };
    delete next[name];
    commitObject(next);
  }

  function toggleTemplateField(name: string, nextValue: boolean) {
    setTemplateFieldOverrides((prev) => ({ ...prev, [name]: nextValue }));
  }

  function handleTargetChange(next: unknown) {
    const value = typeof next === "string" ? next : "";
    setRawModeOverride(null);
    setTemplateFieldOverrides({});
    patch({ target_dag_id: value });
  }

  const taskOptions = externalTaskOptions(tasks, targetId, taskQuery);
  const targetOutsideList =
    targetId !== "" &&
    tasksLoaded &&
    !tasks.some((task) => String(task.id) === targetId);
  const targetHint = tasksFailed
    ? "Tasks could not be loaded. Type a numeric task ID and press Enter to use it."
    : targetOutsideList
      ? `Task ${targetId} is not in the loaded list. Its numeric ID is used as entered.`
      : "Search known tasks, or type a numeric task ID and press Enter to use it.";
  const wait = config.wait_for_completion !== false;
  const onConflict: TriggerOnConflict =
    config.on_conflict === "wait" ? "wait" : "fail";
  const propagate = config.propagate_failure !== false;
  const interval =
    typeof config.poke_interval_seconds === "number"
      ? config.poke_interval_seconds
      : 15;
  const showFillDefaults =
    showStructured && hasMissingDefaults(parsedInputs.values, currentFields);

  const inputsHint = showStructured
    ? "Values match the target task's active published input schema. Supports {{ ds }}, {{ xcom.upstream.key }}, {{ var.name }}, and {{ input.name }}."
    : "Optional JSON object passed to the child run. String values support templates such as {{ ds }}, {{ xcom.upstream.key }}, {{ var.name }}, and {{ input.name }}.";

  const matchedTask = tasks.find((task) => String(task.id) === targetId);
  const targetSummary = targetId
    ? `${matchedTask ? matchedTask.name : `Task ${targetId}`}${
        showStructured ? ` · ${currentFields.length} inputs` : ""
      }`
    : "No target";
  const completionSummary = wait
    ? `Wait · ${interval}s`
    : onConflict === "wait"
      ? `Fire & forget · retry ${interval}s`
      : "Fire & forget";

  const inputActions =
    canShowStructured || showFillDefaults ? (
      <>
        {showFillDefaults ? (
          <Button
            size="small"
            className="h-6 px-2 text-[11px]"
            data-testid="trigger-fill-defaults"
            onClick={() => {
              if (showStructured) {
                commitObject(applyTargetDefaults(parsedInputs.values, currentFields));
              }
            }}
          >
            Fill defaults
          </Button>
        ) : null}
        {canShowStructured ? (
          <Button
            size="small"
            className="h-6 px-2 text-[11px]"
            data-testid="trigger-inputs-mode-toggle"
            onClick={() => setRawModeOverride(showStructured)}
          >
            {showStructured ? "Raw JSON" : "Structured"}
          </Button>
        ) : null}
      </>
    ) : null;

  return (
    <>
      <Block
        key="target-inputs"
        title="Target & Inputs"
        summary={targetSummary}
        fieldNames={["target_dag_id", "inputs"]}
      >
        <Fields readOnly={readOnly}>
          <Field label="Target task" fieldName="target_dag_id" required hint={targetHint}>
            <Select
              showSearch
              optionFilterProp="label"
              allowClear
              style={{ width: "100%" }}
              value={targetId || undefined}
              options={taskOptions}
              onSearchChange={setTaskQuery}
              onChange={handleTargetChange}
            />
          </Field>

          <Field
            label={showStructured ? "Operator Inputs" : "Inputs (JSON)"}
            fieldName="inputs"
            templateable
            hint={inputsHint}
            headerActions={inputActions}
          >
            <div className="flex flex-col gap-1.5" data-testid="trigger-inputs-container">
              {currentStatus === "loading" ? (
                <p className="m-0 text-[11px] text-fg-secondary" data-testid="trigger-schema-status">
                  Loading target task parameters…
                </p>
              ) : currentStatus === "no_active_version" ? (
                <p className="m-0 text-[11px] text-fg-secondary" data-testid="trigger-schema-status">
                  Target task has no active published version. Edit inputs as raw JSON.
                </p>
              ) : currentStatus === "error" ? (
                <p className="m-0 text-[11px] text-fg-secondary" data-testid="trigger-schema-status">
                  Target task parameters could not be loaded. Edit inputs as raw JSON.
                </p>
              ) : currentStatus === "ready" && currentFields.length === 0 ? (
                <p className="m-0 text-[11px] text-fg-secondary" data-testid="trigger-schema-status">
                  Target task defines no input parameters.
                </p>
              ) : parsedInputs.kind === "raw" &&
                isNumericTarget &&
                currentStatus === "ready" &&
                currentFields.length > 0 ? (
                <p className="m-0 text-[11px] text-fg-secondary" data-testid="trigger-schema-status">
                  {parsedInputs.reason === "template_wrapper"
                    ? "Inputs use a top-level template expression. Edit as raw JSON."
                    : "Inputs are not valid JSON object text. Fix JSON below to use structured fields."}
                </p>
              ) : null}

              {showStructured ? (
                <div
                  className="grid grid-cols-1 gap-1.5 sm:grid-cols-2"
                  data-testid="trigger-structured-inputs"
                >
                  {currentFields.map((field) => {
                    const hasKey = Object.prototype.hasOwnProperty.call(
                      parsedInputs.values,
                      field.name,
                    );
                    const rawValue = hasKey ? parsedInputs.values[field.name] : undefined;
                    const defaultHint = formatDefaultHint(field.default);
                    const options = field.options ?? [];
                    const isSelectTemplate =
                      field.type === "select" &&
                      (templateFieldOverrides[field.name] ??
                        (isTemplateString(rawValue) ||
                          (typeof rawValue === "string" &&
                            rawValue !== "" &&
                            !options.includes(rawValue))));
                    const isBoolTemplate =
                      field.type === "boolean" &&
                      (templateFieldOverrides[field.name] ?? isTemplateString(rawValue));
                    const isWide =
                      field.type === "string[]" ||
                      field.type === "number[]" ||
                      (field.type === "boolean" && isBoolTemplate);
                    const tipContent = [
                      field.description,
                      defaultHint !== null && !field.sensitive ? `Default: ${defaultHint}` : null,
                      `Type: ${field.type}`,
                    ]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <div
                        key={field.name}
                        className={`flex min-w-0 flex-col gap-1 rounded-md border border-border bg-surface-2/40 p-1.5${
                          isWide ? " sm:col-span-2" : ""
                        }`}
                        data-testid={`trigger-input-field-${field.name}`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <div className="flex min-w-0 items-center gap-1">
                            <code className="truncate font-mono text-[11px] font-semibold text-foreground" title={field.name}>
                              {field.name}
                            </code>
                            {field.required ? (
                              <span
                                className="text-[10px] font-semibold text-[var(--tone-failed-text)]"
                                aria-label="required"
                              >
                                *
                              </span>
                            ) : null}
                            <FieldHelpTip label={field.name} content={tipContent} />
                          </div>
                          {field.type === "select" ? (
                            <button
                              type="button"
                              className="shrink-0 rounded text-[10px] font-medium text-primary hover:underline"
                              data-testid={`trigger-input-template-toggle-${field.name}`}
                              onClick={() => toggleTemplateField(field.name, !isSelectTemplate)}
                            >
                              {isSelectTemplate ? "List" : "{{ }}"}
                            </button>
                          ) : null}
                        </div>

                        {field.type === "select" ? (
                          isSelectTemplate ? (
                            <Input
                              aria-label={field.name}
                              value={
                                typeof rawValue === "string"
                                  ? rawValue
                                  : rawValue === undefined
                                    ? ""
                                    : String(rawValue)
                              }
                              placeholder="{{ input.value }}"
                              onChange={(event) => {
                                const next = event.target.value;
                                updateParam(field.name, next === "" ? undefined : next);
                              }}
                            />
                          ) : (
                            <Select<string>
                              aria-label={field.name}
                              allowClear
                              style={{ width: "100%" }}
                              value={typeof rawValue === "string" ? rawValue : undefined}
                              placeholder={defaultHint ? `Default: ${defaultHint}` : "Select"}
                              options={options.map((opt) => ({ value: opt, label: opt }))}
                              onChange={(next) => {
                                updateParam(
                                  field.name,
                                  typeof next === "string" && next !== "" ? next : undefined,
                                );
                              }}
                            />
                          )
                        ) : field.type === "boolean" ? (
                          <div className="flex flex-col gap-1">
                            <Select<string>
                              aria-label={field.name}
                              allowClear
                              style={{ width: "100%" }}
                              value={
                                isBoolTemplate
                                  ? "__template__"
                                  : typeof rawValue === "boolean"
                                    ? String(rawValue)
                                    : undefined
                              }
                              placeholder={defaultHint ? `Default: ${defaultHint}` : "Select"}
                              options={[
                                { value: "true", label: "true" },
                                { value: "false", label: "false" },
                                { value: "__template__", label: "Template ({{ ... }})" },
                              ]}
                              onChange={(next) => {
                                if (next === "true") {
                                  toggleTemplateField(field.name, false);
                                  updateParam(field.name, true);
                                } else if (next === "false") {
                                  toggleTemplateField(field.name, false);
                                  updateParam(field.name, false);
                                } else if (next === "__template__") {
                                  toggleTemplateField(field.name, true);
                                  if (!isTemplateString(rawValue)) {
                                    updateParam(field.name, "{{ }}");
                                  }
                                } else {
                                  toggleTemplateField(field.name, false);
                                  updateParam(field.name, undefined);
                                }
                              }}
                            />
                            {isBoolTemplate ? (
                              <Input
                                aria-label={`${field.name} template`}
                                value={typeof rawValue === "string" ? rawValue : ""}
                                placeholder="{{ input.flag }}"
                                onChange={(event) => {
                                  const next = event.target.value;
                                  updateParam(field.name, next === "" ? undefined : next);
                                }}
                              />
                            ) : null}
                          </div>
                        ) : field.type === "number" ? (
                          <Input
                            aria-label={field.name}
                            inputMode="decimal"
                            value={
                              rawValue === undefined
                                ? ""
                                : typeof rawValue === "number" || typeof rawValue === "string"
                                  ? String(rawValue)
                                  : formatValuePreview(rawValue)
                            }
                            placeholder={
                              defaultHint ? `Default: ${defaultHint}` : "Number or {{ ... }}"
                            }
                            onChange={(event) => {
                              updateParam(field.name, parseNumberOrTemplate(event.target.value));
                            }}
                          />
                        ) : field.type === "string[]" || field.type === "number[]" ? (
                          <Input
                            aria-label={field.name}
                            value={
                              rawValue === undefined
                                ? ""
                                : typeof rawValue === "string"
                                  ? rawValue
                                  : formatValuePreview(rawValue)
                            }
                            placeholder={
                              defaultHint ? `Default: ${defaultHint}` : "JSON array or {{ ... }}"
                            }
                            onChange={(event) => {
                              updateParam(field.name, parseArrayOrTemplate(event.target.value));
                            }}
                          />
                        ) : (
                          <Input
                            aria-label={field.name}
                            value={
                              rawValue === undefined
                                ? ""
                                : typeof rawValue === "string"
                                  ? rawValue
                                  : formatValuePreview(rawValue)
                            }
                            placeholder={
                              defaultHint ? `Default: ${defaultHint}` : "Value or {{ ... }}"
                            }
                            onChange={(event) => {
                              const next = event.target.value;
                              updateParam(field.name, next === "" ? undefined : next);
                            }}
                          />
                        )}
                      </div>
                    );
                  })}

                  {extraKeys.length > 0 ? (
                    <div
                      className="flex flex-col gap-1 rounded-md border border-[var(--tone-cancelled-border)] bg-[var(--tone-cancelled-bg)] p-2 sm:col-span-2"
                      data-testid="trigger-extra-inputs"
                    >
                      <span className="text-[11px] font-medium text-[var(--tone-cancelled-text)]">
                        Extra parameters not defined in target task
                      </span>
                      {extraKeys.map((key) => {
                        const value = parsedInputs.values[key];
                        return (
                          <div
                            key={key}
                            className="flex items-center justify-between gap-2 text-[11px]"
                            data-testid={`trigger-extra-input-${key}`}
                          >
                            <div className="min-w-0 truncate">
                              <code className="font-mono font-semibold text-foreground">{key}</code>
                              <span className="text-fg-secondary"> = </span>
                              <code className="font-mono text-fg-secondary">
                                {formatValuePreview(value)}
                              </code>
                            </div>
                            <Button size="small" onClick={() => removeExtraKey(key)}>
                              Remove
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : (
                <Input.TextArea
                  rows={4}
                  spellCheck={false}
                  value={inputsText}
                  placeholder={'{"region": "{{ input.region }}"}'}
                  onChange={(event) => patch({ inputs: event.target.value })}
                />
              )}
            </div>
          </Field>
        </Fields>
      </Block>

      <Block
        key="completion-conflict"
        title="Completion & Conflict"
        summary={completionSummary}
        fieldNames={[
          "wait_for_completion",
          "poke_interval_seconds",
          "on_conflict",
          "propagate_failure",
        ]}
      >
        <Fields readOnly={readOnly}>
          <InlineToggleField
            label="Wait for completion"
            fieldName="wait_for_completion"
            checked={wait}
            onChange={(checked) => patch({ wait_for_completion: checked })}
            hint="On parks this node as rescheduled and checks the child run without holding a worker slot. Off queues the child run and succeeds immediately."
          />
          {!wait ? (
            <div
              className="inspector-callout is-muted"
              data-testid="trigger-fire-and-forget-note"
            >
              <p style={{ margin: 0 }}>
                {onConflict === "wait"
                  ? "Fire-and-forget mode: child failure propagation is hidden. Check interval remains visible because On concurrency conflict is set to Wait for a slot."
                  : "Fire-and-forget mode: waiting options (check interval and child failure propagation) are hidden because this node succeeds as soon as the child run is queued."}
              </p>
            </div>
          ) : null}
          {wait || onConflict === "wait" ? (
            <FieldGrid>
              <Field
                label="On concurrency conflict"
                fieldName="on_conflict"
                hint="Fail fails this node when the target is at its concurrency limit. Wait keeps the node rescheduled and retries the trigger on each poke until a slot frees or timeout_seconds expires."
              >
                <Select<TriggerOnConflict>
                  style={{ width: "100%" }}
                  value={onConflict}
                  options={[
                    { value: "fail", label: "Fail" },
                    { value: "wait", label: "Wait for a slot" },
                  ]}
                  onChange={(value) => patch({ on_conflict: value })}
                />
              </Field>
              <Field
                label="Check every (seconds)"
                fieldName="poke_interval_seconds"
                hint={
                  wait
                    ? `How often a waiting node checks the child run. ${MIN_TRIGGER_POKE_SECONDS} to ${MAX_TRIGGER_POKE_SECONDS}; default 15.`
                    : `How often to retry triggering while waiting for a concurrency slot. ${MIN_TRIGGER_POKE_SECONDS} to ${MAX_TRIGGER_POKE_SECONDS}; default 15.`
                }
              >
                <InputNumber
                  min={MIN_TRIGGER_POKE_SECONDS}
                  max={MAX_TRIGGER_POKE_SECONDS}
                  style={{ width: "100%" }}
                  value={interval}
                  onChange={(value) =>
                    patch({
                      poke_interval_seconds:
                        typeof value === "number" ? value : undefined,
                    })
                  }
                />
              </Field>
            </FieldGrid>
          ) : (
            <Field
              label="On concurrency conflict"
              fieldName="on_conflict"
              hint="Fail fails this node when the target is at its concurrency limit. Wait keeps the node rescheduled and retries the trigger on each poke until a slot frees or timeout_seconds expires."
            >
              <Select<TriggerOnConflict>
                style={{ width: "100%" }}
                value={onConflict}
                options={[
                  { value: "fail", label: "Fail" },
                  { value: "wait", label: "Wait for a slot" },
                ]}
                onChange={(value) => patch({ on_conflict: value })}
              />
            </Field>
          )}
          {wait ? (
            <InlineToggleField
              label="Propagate child failure"
              fieldName="propagate_failure"
              checked={propagate}
              onChange={(checked) => patch({ propagate_failure: checked })}
              hint="When waiting and the child ends failed or cancelled, fail this parent node. Off still succeeds and publishes the child status."
            />
          ) : null}
          <p className="inspector-note--muted">
            Child runs have independent lifecycles: cancelling this parent run marks
            this waiting node cancelled but does not cancel a queued or running child.
          </p>
        </Fields>
      </Block>
    </>
  );
}
