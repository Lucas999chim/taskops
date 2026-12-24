import { readInputFields, type InputField } from "@/lib/runInputs";

export type TargetInputField = InputField & {
  description?: string;
};

export type ParsedTriggerInputs =
  | { kind: "empty"; values: Record<string, unknown> }
  | { kind: "object"; values: Record<string, unknown> }
  | { kind: "raw"; reason: "invalid" | "template_wrapper" };

export function isTemplateString(value: unknown): value is string {
  return typeof value === "string" && value.includes("{{");
}

/**
 * Extract the `start` node's input schema from a task version definition.
 * Preserves optional `description` text when present on an input definition.
 */
export function extractStartInputs(definition: unknown): TargetInputField[] {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return [];
  const nodes = (definition as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return [];
  const startNode = nodes.find(
    (node) =>
      node &&
      typeof node === "object" &&
      !Array.isArray(node) &&
      (node as { operator?: unknown }).operator === "start",
  ) as { inputs?: unknown } | undefined;
  if (!startNode || !Array.isArray(startNode.inputs)) return [];

  const parsed = readInputFields(startNode.inputs);
  const descriptionByName = new Map<string, string>();
  for (const rawItem of startNode.inputs) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const item = rawItem as { name?: unknown; description?: unknown };
    if (typeof item.name === "string" && typeof item.description === "string" && item.description.trim() !== "") {
      descriptionByName.set(item.name, item.description.trim());
    }
  }
  return parsed.map((field) => {
    const description = descriptionByName.get(field.name);
    return description ? { ...field, description } : field;
  });
}

/** Parse `config.inputs` into a structured map when safely representable. */
export function parseTriggerInputs(raw: unknown): ParsedTriggerInputs {
  if (raw === undefined || raw === null) {
    return { kind: "empty", values: {} };
  }
  if (typeof raw === "object") {
    if (Array.isArray(raw)) {
      return { kind: "raw", reason: "invalid" };
    }
    return { kind: "object", values: { ...(raw as Record<string, unknown>) } };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { kind: "empty", values: {} };
    if (trimmed.startsWith("{{") && !trimmed.startsWith("{")) {
      return { kind: "raw", reason: "template_wrapper" };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { kind: "raw", reason: "invalid" };
      }
      return { kind: "object", values: parsed as Record<string, unknown> };
    } catch {
      return {
        kind: "raw",
        reason: trimmed.includes("{{") ? "template_wrapper" : "invalid",
      };
    }
  }
  return { kind: "raw", reason: "invalid" };
}

/** Format an input value for display inside Raw JSON mode. */
export function formatTriggerInputsText(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return "";
  }
}

/**
 * Normalize text typed into a `number` parameter field:
 * - empty/whitespace -> undefined (removes the key)
 * - finite numeric literal -> JSON number
 * - template expression or partial text -> preserved as string
 */
export function parseNumberOrTemplate(text: string): number | string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (trimmed.includes("{{")) return text;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return text;
}

/**
 * Normalize text typed into an array parameter field (`string[]` / `number[]`).
 * Parses valid JSON arrays; preserves template strings and in-progress edits as text.
 */
export function parseArrayOrTemplate(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (trimmed.includes("{{") && !trimmed.startsWith("[")) return text;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Keep raw text while user is still typing or using a template expression.
  }
  return text;
}

export function formatDefaultHint(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

export function formatValuePreview(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Apply missing target defaults without clobbering any existing key. */
export function applyTargetDefaults(
  current: Record<string, unknown>,
  fields: readonly TargetInputField[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(next, field.name)) continue;
    if (field.default === undefined || field.sensitive || field.type === "file") continue;
    next[field.name] = Array.isArray(field.default) ? [...field.default] : field.default;
  }
  return next;
}

export function hasMissingDefaults(
  current: Record<string, unknown>,
  fields: readonly TargetInputField[],
): boolean {
  return fields.some(
    (field) =>
      !Object.prototype.hasOwnProperty.call(current, field.name) &&
      field.default !== undefined &&
      !field.sensitive &&
      field.type !== "file",
  );
}
