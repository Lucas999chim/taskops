"use client";

import { useId, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";

import { Button, Input, InputNumber, Select, Switch, Typography } from "@/components/ui/kit";
import {
  INPUT_TYPES,
  inputFieldError,
  variableError,
  type InputDefault,
  type InputField,
  type InputType,
  type TaskVariable,
} from "@/lib/runInputs";

export function InputFieldsTable({
  fields,
  onChange,
  readOnly = false,
  showHeading = true,
}: {
  fields: InputField[];
  onChange: (fields: InputField[]) => void;
  readOnly?: boolean;
  showHeading?: boolean;
}) {
  const baseId = useId();

  function update(index: number, patch: Partial<InputField>) {
    onChange(fields.map((field, fieldIndex) => (fieldIndex === index ? { ...field, ...patch } : field)));
  }

  return (
    <section
      className="flex w-full min-w-0 flex-col gap-2"
      data-testid="start-inputs-editor"
    >
      {showHeading ? (
        <div style={{ fontSize: 14, lineHeight: "22px", fontWeight: 600 }}>Inputs</div>
      ) : null}
      {fields.length === 0 ? (
        <Typography.Text type="secondary" className="text-xs">
          No inputs
        </Typography.Text>
      ) : (
        fields.map((field, index) => {
          const error = inputFieldError(fields, index);
          const deleteLabel = field.name.trim()
            ? `Delete input ${field.name.trim()}`
            : `Delete input ${index + 1}`;
          const requiredId = `${baseId}-req-${index}`;
          const sensitiveId = `${baseId}-sen-${index}`;
          const showDefault = !field.sensitive && field.type !== "file";
          const pairTypeAndDefault =
            showDefault &&
            (field.type === "string" || field.type === "number" || field.type === "boolean");

          const typeControl = (
            <label className="flex min-w-0 flex-col gap-1">
              <span className="inspector-label">Type</span>
              <Select
                aria-label="Type"
                style={{ width: "100%" }}
                value={field.type}
                disabled={readOnly}
                options={INPUT_TYPES.map((type) => ({ value: type, label: type }))}
                onChange={(type: InputType) => update(index, { type, default: undefined })}
              />
            </label>
          );

          const defaultField = showDefault ? (
            <label className="flex min-w-0 flex-col gap-1">
              <span className="inspector-label">Default</span>
              {defaultControl(field, readOnly, (value) => update(index, { default: value }))}
            </label>
          ) : null;

          return (
            <div
              key={index}
              data-testid={`start-input-card-${index}`}
              className="flex w-full min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface-2/40 p-2"
            >
              <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-1.5">
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="inspector-label">Name</span>
                  <Input
                    aria-label="Name"
                    placeholder="input_name"
                    className="font-mono text-xs"
                    spellCheck={false}
                    value={field.name}
                    disabled={readOnly}
                    onChange={(event) => update(index, { name: event.target.value })}
                  />
                </label>
                <Button
                  size="small"
                  type="text"
                  danger
                  disabled={readOnly}
                  className="env-kv-editor__remove"
                  aria-label={deleteLabel}
                  title={deleteLabel}
                  icon={<Trash2 aria-hidden="true" />}
                  onClick={() => onChange(fields.filter((_, fieldIndex) => fieldIndex !== index))}
                />
              </div>

              {pairTypeAndDefault ? (
                <div className="inspector-field-grid">
                  {typeControl}
                  {defaultField}
                </div>
              ) : (
                <>
                  {typeControl}
                  {field.type === "select" ? (
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className="inspector-label">Options (comma separated)</span>
                      <Input
                        aria-label="Options"
                        placeholder="fast, safe"
                        disabled={readOnly}
                        value={(field.options ?? []).join(", ")}
                        onChange={(event) =>
                          update(index, {
                            options: event.target.value
                              .split(",")
                              .map((option) => option.trim())
                              .filter(Boolean),
                            default: undefined,
                          })
                        }
                      />
                    </label>
                  ) : null}
                  {defaultField}
                </>
              )}

              <div className="inspector-field-grid">
                <div className={`inspector-toggle-row${readOnly ? " is-disabled" : ""}`}>
                  <div className="inspector-toggle-row__meta">
                    <label htmlFor={requiredId} className="inspector-toggle-row__label">
                      Required
                    </label>
                  </div>
                  <Switch
                    id={requiredId}
                    size="small"
                    aria-label="Required"
                    checked={field.required}
                    disabled={readOnly}
                    onChange={(required) => update(index, { required })}
                  />
                </div>
                <div className={`inspector-toggle-row${readOnly ? " is-disabled" : ""}`}>
                  <div className="inspector-toggle-row__meta">
                    <label htmlFor={sensitiveId} className="inspector-toggle-row__label">
                      Sensitive
                    </label>
                  </div>
                  <Switch
                    id={sensitiveId}
                    size="small"
                    aria-label="Sensitive"
                    checked={field.sensitive}
                    disabled={readOnly}
                    onChange={(sensitive) =>
                      update(index, { sensitive, default: sensitive ? undefined : field.default })
                    }
                  />
                </div>
              </div>

              {error ? (
                <span className="inspector-error" role="alert">
                  {error}
                </span>
              ) : null}
            </div>
          );
        })
      )}
      <Button
        size="small"
        type="dashed"
        disabled={readOnly}
        data-testid="start-input-add"
        icon={<Plus aria-hidden="true" />}
        className="self-start"
        onClick={() =>
          onChange([...fields, { name: "", type: "string", required: false, sensitive: false }])
        }
      >
        Add input
      </Button>
    </section>
  );
}

export function VariablesTable({
  variables,
  onChange,
  readOnly = false,
  showHeading = true,
}: {
  variables: TaskVariable[];
  onChange: (variables: TaskVariable[]) => void;
  readOnly?: boolean;
  showHeading?: boolean;
}) {
  function update(index: number, patch: Partial<TaskVariable>) {
    onChange(
      variables.map((variable, variableIndex) =>
        variableIndex === index ? { ...variable, ...patch } : variable,
      ),
    );
  }

  return (
    <section
      className="env-kv-editor"
      data-testid="start-variables-editor"
    >
      {showHeading ? (
        <div style={{ fontSize: 14, lineHeight: "22px", fontWeight: 600 }}>Variables</div>
      ) : null}
      {variables.length === 0 ? (
        <Typography.Text type="secondary" className="text-xs">
          No variables
        </Typography.Text>
      ) : (
        <div className="env-kv-editor__list">
          {variables.map((variable, index) => {
            const error = variableError(variables, index);
            const deleteLabel = variable.name.trim()
              ? `Delete variable ${variable.name.trim()}`
              : `Delete variable ${index + 1}`;
            return (
              <div
                key={index}
                className="env-kv-editor__item"
                data-testid={`start-variable-row-${index}`}
              >
                <div className="env-kv-editor__row">
                  <Input
                    aria-label="Name"
                    placeholder="NAME"
                    spellCheck={false}
                    status={error ? "error" : undefined}
                    className="env-kv-editor__key font-mono text-xs"
                    value={variable.name}
                    disabled={readOnly}
                    onChange={(event) => update(index, { name: event.target.value })}
                  />
                  <Input
                    aria-label="Value"
                    placeholder="Value (optional)"
                    spellCheck={false}
                    className="env-kv-editor__value font-mono text-xs"
                    value={variable.value}
                    disabled={readOnly}
                    onChange={(event) => update(index, { value: event.target.value })}
                  />
                  <Button
                    size="small"
                    type="text"
                    danger
                    disabled={readOnly}
                    className="env-kv-editor__remove"
                    aria-label={deleteLabel}
                    title={deleteLabel}
                    icon={<Trash2 aria-hidden="true" />}
                    onClick={() =>
                      onChange(variables.filter((_, variableIndex) => variableIndex !== index))
                    }
                  />
                </div>
                {error ? (
                  <span className="inspector-error" role="alert">
                    {error}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <Button
        size="small"
        type="dashed"
        disabled={readOnly}
        data-testid="start-variable-add"
        icon={<Plus aria-hidden="true" />}
        onClick={() => onChange([...variables, { name: "", value: "" }])}
      >
        Add variable
      </Button>
    </section>
  );
}

function defaultControl(
  field: InputField,
  readOnly: boolean,
  onChange: (value: InputDefault | undefined) => void,
): ReactNode {
  switch (field.type) {
    case "string":
      return (
        <Input
          aria-label="Default"
          placeholder="Optional"
          disabled={readOnly}
          value={typeof field.default === "string" ? field.default : ""}
          onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
        />
      );
    case "select":
      return (
        <Select
          aria-label="Default"
          allowClear
          style={{ width: "100%" }}
          disabled={readOnly}
          placeholder="Optional"
          value={typeof field.default === "string" ? field.default : undefined}
          options={(field.options ?? []).map((option) => ({ value: option, label: option }))}
          onChange={(value: string | undefined) => onChange(value || undefined)}
        />
      );
    case "number":
      return (
        <InputNumber
          aria-label="Default"
          placeholder="Optional"
          style={{ width: "100%" }}
          disabled={readOnly}
          value={typeof field.default === "number" ? field.default : undefined}
          onChange={(value) => onChange(typeof value === "number" ? value : undefined)}
        />
      );
    case "boolean":
      return (
        <Select
          aria-label="Default"
          allowClear
          placeholder="Optional"
          style={{ width: "100%" }}
          disabled={readOnly}
          value={field.default === true ? "true" : field.default === false ? "false" : undefined}
          options={[
            { value: "true", label: "true" },
            { value: "false", label: "false" },
          ]}
          onChange={(value) => {
            if (value === "true") onChange(true);
            else if (value === "false") onChange(false);
            else onChange(undefined);
          }}
        />
      );
    case "string[]":
      return (
        <Select
          aria-label="Default"
          mode="tags"
          placeholder="Optional"
          style={{ width: "100%" }}
          disabled={readOnly}
          value={Array.isArray(field.default) ? field.default.filter((item) => typeof item === "string") : []}
          onChange={(value: string[]) => onChange(value.length > 0 ? value : undefined)}
        />
      );
    case "number[]":
      return (
        <Select
          aria-label="Default"
          mode="tags"
          placeholder="Optional"
          style={{ width: "100%" }}
          disabled={readOnly}
          value={
            Array.isArray(field.default)
              ? field.default.filter((item) => typeof item === "number").map(String)
              : []
          }
          onChange={(value: string[]) => {
            const numbers = value.map(Number).filter((item) => Number.isFinite(item));
            onChange(numbers.length > 0 ? numbers : undefined);
          }}
        />
      );
    case "file":
      return null;
    default: {
      const unknown: never = field.type;
      return unknown;
    }
  }
}
