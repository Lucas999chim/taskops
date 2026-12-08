"use client";

import { Button, Input, InputNumber, Select, Switch, Typography } from "@/components/ui/kit";
import type { ReactNode } from "react";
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
}: {
  fields: InputField[];
  onChange: (fields: InputField[]) => void;
  readOnly?: boolean;
}) {
  function update(index: number, patch: Partial<InputField>) {
    onChange(fields.map((field, fieldIndex) => (fieldIndex === index ? { ...field, ...patch } : field)));
  }

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontSize: 14, lineHeight: "22px", fontWeight: 600 }}>Inputs</div>
      {fields.length === 0 ? (
        <Typography.Text type="secondary">No inputs</Typography.Text>
      ) : (
        fields.map((field, index) => {
          const error = inputFieldError(fields, index);
          return (
          <div key={index} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <label style={{ flex: 1, display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Name</span>
                <Input
                  aria-label="Name"
                  placeholder="Required"
                  value={field.name}
                  disabled={readOnly}
                  onChange={(event) => update(index, { name: event.target.value })}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Type</span>
                <Select
                  aria-label="Type"
                  style={{ width: 120 }}
                  value={field.type}
                  disabled={readOnly}
                  options={INPUT_TYPES.map((type) => ({ value: type, label: type }))}
                  onChange={(type: InputType) => update(index, { type, default: undefined })}
                />
              </label>
            </div>
            {field.type === "select" ? (
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>
                  Options (comma separated)
                </span>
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
            <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <span>Required</span>
                <Switch
                  checked={field.required}
                  disabled={readOnly}
                  onChange={(required) => update(index, { required })}
                />
              </label>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <span>Sensitive</span>
                <Switch
                  checked={field.sensitive}
                  disabled={readOnly}
                  onChange={(sensitive) =>
                    update(index, { sensitive, default: sensitive ? undefined : field.default })
                  }
                />
              </label>
            </div>
            {field.sensitive || field.type === "file" ? null : (
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Default</span>
                {defaultControl(field, readOnly, (value) => update(index, { default: value }))}
              </label>
            )}
            {error ? <Typography.Text type="danger">{error}</Typography.Text> : null}
            <Button
              danger
              disabled={readOnly}
              onClick={() => onChange(fields.filter((_, fieldIndex) => fieldIndex !== index))}
            >
              Delete
            </Button>
          </div>
          );
        })
      )}
      <Button
        disabled={readOnly}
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
}: {
  variables: TaskVariable[];
  onChange: (variables: TaskVariable[]) => void;
  readOnly?: boolean;
}) {
  function update(index: number, patch: Partial<TaskVariable>) {
    onChange(
      variables.map((variable, variableIndex) =>
        variableIndex === index ? { ...variable, ...patch } : variable,
      ),
    );
  }

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontSize: 14, lineHeight: "22px", fontWeight: 600 }}>Variables</div>
      {variables.length === 0 ? (
        <Typography.Text type="secondary">No variables</Typography.Text>
      ) : (
        variables.map((variable, index) => (
          <div key={index} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Name</span>
              <Input
                aria-label="Name"
                placeholder="Required"
                value={variable.name}
                disabled={readOnly}
                onChange={(event) => update(index, { name: event.target.value })}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>Value</span>
              <Input
                aria-label="Value"
                placeholder="May be empty"
                value={variable.value}
                disabled={readOnly}
                onChange={(event) => update(index, { value: event.target.value })}
              />
            </label>
            {variableError(variables, index) ? (
              <Typography.Text type="danger">{variableError(variables, index)}</Typography.Text>
            ) : null}
            <Button
              danger
              disabled={readOnly}
              onClick={() => onChange(variables.filter((_, variableIndex) => variableIndex !== index))}
            >
              Delete
            </Button>
          </div>
        ))
      )}
      <Button
        disabled={readOnly}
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
          disabled={readOnly}
          value={typeof field.default === "string" ? field.default : ""}
          onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
        />
      );
    case "select":
      return (
        <Select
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
          style={{ width: "100%" }}
          disabled={readOnly}
          value={typeof field.default === "number" ? field.default : undefined}
          onChange={(value) => onChange(typeof value === "number" ? value : undefined)}
        />
      );
    case "boolean":
      return (
        <Select
          allowClear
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
          mode="tags"
          style={{ width: "100%" }}
          disabled={readOnly}
          value={Array.isArray(field.default) ? field.default.filter((item) => typeof item === "string") : []}
          onChange={(value: string[]) => onChange(value.length > 0 ? value : undefined)}
        />
      );
    case "number[]":
      return (
        <Select
          mode="tags"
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
