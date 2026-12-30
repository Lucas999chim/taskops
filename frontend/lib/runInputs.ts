import type { DagDefinition } from "@/lib/dagDefinition";

export const INPUT_TYPES = ["string", "select", "number", "boolean", "file", "string[]", "number[]"] as const;

export type InputType = (typeof INPUT_TYPES)[number];

export type InputDefault = string | number | boolean | string[] | number[];

export type InputField = {
  name: string;
  type: InputType;
  required: boolean;
  sensitive: boolean;
  default?: InputDefault;
  /** Allowed values for a select field. */
  options?: string[];
};

export type TaskVariable = {
  name: string;
  value: string;
  description?: string;
};

export type InputFileValue = {
  name: string;
  content_base64: string;
  size: number;
};

export type InputFormValue = InputDefault | InputFileValue;

export type InputFormValues = Record<string, InputFormValue | undefined>;

export type InputFieldErrors = Record<string, string>;

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_NAME = 64;

export function readInputFields(raw: unknown): InputField[] {
  if (!Array.isArray(raw)) return [];
  const fields: InputField[] = [];
  for (const item of raw) {
    const field = readField(item);
    if (field) fields.push(field);
  }
  return fields;
}

export function readVariables(raw: unknown): TaskVariable[] {
  if (!Array.isArray(raw)) return [];
  const variables: TaskVariable[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    const value = typeof record.value === "string" ? record.value : "";
    const description =
      typeof record.description === "string" && record.description.trim() !== ""
        ? record.description.trim()
        : undefined;
    variables.push(description ? { name, value, description } : { name, value });
  }
  return variables;
}

export function writeInputFields(fields: InputField[]): InputField[] | undefined {
  if (fields.length === 0) return undefined;
  return fields.map((field) => {
    const stored: InputField = {
      name: field.name,
      type: field.type,
      required: field.required,
      sensitive: field.sensitive,
    };
    if (field.default !== undefined && !field.sensitive && field.type !== "file") {
      stored.default = field.default;
    }
    if (field.type === "select") {
      stored.options = [...(field.options ?? [])];
    }
    return stored;
  });
}

export function writeVariables(variables: TaskVariable[]): TaskVariable[] | undefined {
  if (variables.length === 0) return undefined;
  return variables.map((variable) => {
    const description = variable.description?.trim();
    return description
      ? { name: variable.name, value: variable.value, description }
      : { name: variable.name, value: variable.value };
  });
}

export function inputFieldError(fields: InputField[], index: number): string | null {
  const field = fields[index];
  if (!field) return null;
  const name = field.name.trim();
  if (name === "") return "Name is required";
  if (field.name !== name || !NAME_PATTERN.test(field.name) || field.name.length > MAX_NAME) {
    return "Use letters, digits, and underscores, starting with a letter or underscore";
  }
  if (fields.some((other, otherIndex) => otherIndex !== index && other.name.trim() === name)) {
    return "Name is already used";
  }
  if (field.sensitive && field.default !== undefined) return "Sensitive inputs cannot have a default";
  if (field.type === "file" && field.default !== undefined) return "File inputs cannot have a default";
  if (field.type === "select") {
    const options = field.options ?? [];
    if (options.length === 0) return "Add at least one option";
    if (options.some((option) => option.trim() === "")) return "Options cannot be blank";
    if (new Set(options).size !== options.length) return "Options must be unique";
    if (typeof field.default === "string" && !options.includes(field.default)) {
      return "Default must be one of the options";
    }
  }
  return null;
}

export function variableError(variables: TaskVariable[], index: number): string | null {
  const variable = variables[index];
  if (!variable) return null;
  const name = variable.name.trim();
  if (name === "") return "Name is required";
  if (variable.name !== name || !NAME_PATTERN.test(variable.name) || variable.name.length > MAX_NAME) {
    return "Use letters, digits, and underscores, starting with a letter or underscore";
  }
  if (variables.some((other, otherIndex) => otherIndex !== index && other.name.trim() === name)) {
    return "Name is already used";
  }
  return null;
}

export function startFields(definition: DagDefinition): InputField[] {
  const start = definition.nodes.find((node) => node.operator === "start");
  return start?.inputs ?? [];
}

export function defaultsOf(fields: InputField[], current: InputFormValues): InputFormValues {
  const next: InputFormValues = { ...current };
  for (const field of fields) {
    if (field.default !== undefined) next[field.name] = field.default;
  }
  return next;
}

/**
 * Values for a freshly opened Run form.
 *
 * A draft the reader already edited for this exact task/version is kept.
 * Otherwise the configured defaults seed the form, so a Run started from the
 * Dashboard or the task list shows the same values the task would use without
 * edits instead of a blank form.
 */
export function seedInputValues(
  fields: InputField[],
  draft: { key: string; values: InputFormValues } | null,
  formKey: string,
): InputFormValues {
  if (draft && draft.key === formKey) return draft.values;
  return defaultsOf(fields, {});
}

/** Client-side required check before a trigger request leaves the page.

 * The server remains the authority; this only avoids a round trip for the
 * obvious empty field and gives the inline form the same messages it shows
 * for a 422 response.
 */
export function requiredFieldErrors(
  fields: InputField[],
  values: InputFormValues,
): InputFieldErrors {
  const errors: InputFieldErrors = {};
  for (const field of fields) {
    if (!field.required) continue;
    if (submittedValue(field, values[field.name]) !== undefined) continue;
    errors[field.name] = "Required";
  }
  return errors;
}

export async function toSubmission(
  fields: InputField[],
  values: InputFormValues,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  for (const field of fields) {
    const submitted = submittedValue(field, values[field.name]);
    if (submitted !== undefined) body[field.name] = submitted;
  }
  return body;
}

export function fieldErrorsFrom(body: unknown): InputFieldErrors | null {
  if (!body || typeof body !== "object" || !("detail" in body)) return null;
  const detail = (body as { detail: unknown }).detail;
  if (!detail || typeof detail !== "object" || !("reason" in detail)) return null;
  const record = detail as { reason?: unknown; errors?: unknown };
  if (record.reason !== "inputs_invalid" || !Array.isArray(record.errors)) return null;
  const errors: InputFieldErrors = {};
  for (const item of record.errors) {
    if (!item || typeof item !== "object") continue;
    const row = item as { field?: unknown; message?: unknown };
    if (typeof row.message !== "string") continue;
    errors[typeof row.field === "string" ? row.field : ""] = row.message;
  }
  return errors;
}

export function readSchemaFields(body: unknown): InputField[] {
  if (!body || typeof body !== "object" || !("fields" in body)) return [];
  return readInputFields((body as { fields: unknown }).fields);
}

export async function fileToUpload(file: File): Promise<InputFileValue> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return { name: file.name, content_base64: btoa(binary), size: file.size };
}

function readField(item: unknown): InputField | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  if (!isInputType(record.type)) return null;
  const sensitive = record.sensitive === true;
  const field: InputField = {
    name,
    type: record.type,
    required: record.required === true,
    sensitive,
  };
  if (!sensitive && record.type !== "file" && record.default !== undefined && record.default !== null) {
    field.default = record.default as InputDefault;
  }
  if (record.type === "select" && Array.isArray(record.options)) {
    field.options = record.options.filter((option): option is string => typeof option === "string");
  }
  return field;
}

function isInputType(value: unknown): value is InputType {
  return typeof value === "string" && (INPUT_TYPES as readonly string[]).includes(value);
}

function submittedValue(field: InputField, value: InputFormValue | undefined): unknown {
  switch (field.type) {
    case "string":
    case "select":
      return typeof value === "string" && value !== "" ? value : undefined;
    case "number":
      return typeof value === "number" ? value : undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "string[]":
      return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")
        ? value
        : undefined;
    case "number[]":
      return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "number")
        ? value
        : undefined;
    case "file":
      if (!value || typeof value !== "object" || Array.isArray(value) || !("content_base64" in value)) {
        return undefined;
      }
      return { name: value.name, content_base64: value.content_base64 };
    default: {
      const unknown: never = field.type;
      return unknown;
    }
  }
}
