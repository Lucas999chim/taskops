"use client";

import { App, Button, Input, InputNumber, Modal, Select, Typography, Upload } from "@/components/ui/kit";
import { useRef, useState, type ReactNode } from "react";
import {
  defaultsOf,
  fieldErrorsFrom,
  fileToUpload,
  toSubmission,
  type InputField,
  type InputFieldErrors,
  type InputFileValue,
  type InputFormValue,
  type InputFormValues,
} from "@/lib/runInputs";

export function RunInputsForm({
  fields,
  values,
  errors,
  onChange,
}: {
  fields: InputField[];
  values: InputFormValues;
  errors: InputFieldErrors;
  onChange: (values: InputFormValues) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 12 }}>
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <Button onClick={() => onChange(defaultsOf(fields, {}))}>Reset</Button>
      </div>
      {errors[""] ? <Typography.Text type="danger">{errors[""]}</Typography.Text> : null}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: 12,
        }}
      >
        {fields.map((field) => {
          const control = valueControl(field, values[field.name], (value) =>
            onChange({ ...values, [field.name]: value }),
          );
          const fullWidth = field.type === "file" || field.type === "string[]" || field.type === "number[]";
          const body = (
            <>
              <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{field.name}</span>
              {control}
              {errors[field.name] ? (
                <Typography.Text type="danger">{errors[field.name]}</Typography.Text>
              ) : null}
            </>
          );
          const style = {
            display: "flex",
            flexDirection: "column" as const,
            gap: 4,
            gridColumn: fullWidth ? "1 / -1" : undefined,
          };
          return field.type === "file" ? (
            <div key={field.name} style={style}>
              {body}
            </div>
          ) : (
            <label key={field.name} style={style}>
              {body}
            </label>
          );
        })}
      </div>
    </div>
  );
}

export type RunWithInputs = (request: {
  fields: InputField[];
  okText: "Debug" | "Dry run" | "Try run" | "Run";
  submit: (inputs: Record<string, unknown>) => Promise<Response>;
  onAccepted: (run: { id: number | null }) => void | Promise<void>;
  onError: (body: unknown, status: number) => void;
}) => Promise<void>;

export function useRunInputsModal(): { runWithInputs: RunWithInputs; modal: ReactNode } {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState<InputField[]>([]);
  const [values, setValues] = useState<InputFormValues>({});
  const [errors, setErrors] = useState<InputFieldErrors>({});
  const [okText, setOkText] = useState<"Debug" | "Dry run" | "Try run" | "Run">("Debug");
  const [submitting, setSubmitting] = useState(false);
  const requestRef = useRef<Parameters<RunWithInputs>[0] | null>(null);

  async function runWithInputs(request: Parameters<RunWithInputs>[0]) {
    if (request.fields.length === 0) {
      await finish(request, {});
      return;
    }
    requestRef.current = request;
    setFields(request.fields);
    setValues({});
    setErrors({});
    setOkText(request.okText);
    setOpen(true);
  }

  async function finish(request: Parameters<RunWithInputs>[0], inputs: Record<string, unknown>) {
    const response = await request.submit(inputs);
    const body: unknown = await response.json().catch(() => null);
    const rejected = response.status === 422 ? fieldErrorsFrom(body) : null;
    if (rejected) {
      setErrors(rejected);
      message.error("Inputs were rejected. Fix the fields and run again.");
      return;
    }
    if (!response.ok) {
      request.onError(body, response.status);
      return;
    }
    setOpen(false);
    const runId =
      body && typeof body === "object" && "id" in body && typeof body.id === "number" ? body.id : null;
    await request.onAccepted({ id: runId });
  }

  async function submitModal() {
    const request = requestRef.current;
    if (!request) return;
    setSubmitting(true);
    try {
      await finish(request, await toSubmission(fields, values));
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSubmitting(false);
    }
  }

  const modal = (
    <Modal
      title="Inputs"
      open={open}
      okText={okText}
      cancelText="Cancel"
      confirmLoading={submitting}
      onCancel={() => {
        if (!submitting) setOpen(false);
      }}
      onOk={() => void submitModal()}
    >
      <RunInputsForm fields={fields} values={values} errors={errors} onChange={setValues} />
    </Modal>
  );

  return { runWithInputs, modal };
}

function valueControl(
  field: InputField,
  value: InputFormValue | undefined,
  onChange: (value: InputFormValue | undefined) => void,
): ReactNode {
  const placeholder = field.required ? "Required" : "Optional";
  switch (field.type) {
    case "string":
      if (field.sensitive) {
        return (
          <Input.Password
            visibilityToggle={false}
            autoComplete="off"
            placeholder={placeholder}
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.target.value)}
          />
        );
      }
      return (
        <Input
          placeholder={placeholder}
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
        />
      );
    case "select":
      return (
        <Select
          allowClear
          style={{ width: "100%" }}
          placeholder={placeholder}
          value={typeof value === "string" ? value : undefined}
          options={(field.options ?? []).map((option) => ({ value: option, label: option }))}
          onChange={(next: string | undefined) => onChange(next || undefined)}
        />
      );
    case "number":
      return (
        <InputNumber
          style={{ width: "100%" }}
          placeholder={placeholder}
          value={typeof value === "number" ? value : undefined}
          onChange={(next) => onChange(typeof next === "number" ? next : undefined)}
        />
      );
    case "boolean":
      return (
        <Select
          allowClear
          style={{ width: "100%" }}
          placeholder={placeholder}
          value={value === true ? "true" : value === false ? "false" : undefined}
          options={[
            { value: "true", label: "true" },
            { value: "false", label: "false" },
          ]}
          onChange={(next) => {
            if (next === "true") onChange(true);
            else if (next === "false") onChange(false);
            else onChange(undefined);
          }}
        />
      );
    case "string[]":
      return (
        <Select
          mode="tags"
          style={{ width: "100%" }}
          placeholder={placeholder}
          value={Array.isArray(value) ? value.filter((item) => typeof item === "string") : []}
          onChange={(next: string[]) => onChange(next.length > 0 ? next : undefined)}
        />
      );
    case "number[]":
      return (
        <Select
          mode="tags"
          style={{ width: "100%" }}
          placeholder={placeholder}
          value={Array.isArray(value) ? value.filter((item) => typeof item === "number").map(String) : []}
          onChange={(next: string[]) => {
            const numbers = next.map(Number).filter((item) => Number.isFinite(item));
            onChange(numbers.length > 0 ? numbers : undefined);
          }}
        />
      );
    case "file":
      return (
        <FileControl
          field={field}
          value={isFileValue(value) ? value : undefined}
          onChange={onChange}
        />
      );
    default: {
      const unknown: never = field.type;
      return unknown;
    }
  }
}

function FileControl({
  field,
  value,
  onChange,
}: {
  field: InputField;
  value: InputFileValue | undefined;
  onChange: (value: InputFormValue | undefined) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <Upload
        maxCount={1}
        showUploadList={false}
        beforeUpload={(file) => {
          void fileToUpload(file).then(onChange);
          return false;
        }}
      >
        <Button>Select file</Button>
      </Upload>
      {value ? (
        <Typography.Text type="secondary">
          {field.sensitive ? `${value.size} bytes` : value.name}
        </Typography.Text>
      ) : null}
    </div>
  );
}

function isFileValue(value: InputFormValue | undefined): value is InputFileValue {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && "content_base64" in value);
}
