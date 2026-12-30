"use client";

import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { Plus, Trash2 } from "lucide-react";

import { Button, Input } from "@/components/ui/kit";
import { parseEnvText } from "@/lib/dagDefinition";

export type EnvRow = {
  id: string;
  key: string;
  value: string;
};

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

let nextRowId = 1;
function createRowId(): string {
  nextRowId += 1;
  return `env-row-${nextRowId}`;
}

export function rowsFromEnv(env: Record<string, string> | undefined): EnvRow[] {
  if (!env) return [];
  return Object.entries(env).map(([key, value]) => ({
    id: createRowId(),
    key,
    value: typeof value === "string" ? value : String(value ?? ""),
  }));
}

export function envFromRows(rows: readonly EnvRow[]): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (!(key in result)) {
      result[key] = row.value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function validateEnvRows(rows: readonly EnvRow[]): Record<string, string> {
  const errors: Record<string, string> = {};
  const counts = new Map<string, number>();

  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  for (const row of rows) {
    const key = row.key.trim();
    if (!key) {
      if (row.value !== "") {
        errors[row.id] = "Key is required.";
      }
      continue;
    }
    if (!ENV_KEY_PATTERN.test(key)) {
      errors[row.id] = "Use letters, digits, and underscores only; cannot start with a digit.";
      continue;
    }
    if ((counts.get(key) ?? 0) > 1) {
      errors[row.id] = `Duplicate key "${key}".`;
    }
  }

  return errors;
}

export function firstEnvRowError(rows: readonly EnvRow[]): string | null {
  const errors = validateEnvRows(rows);
  for (const row of rows) {
    const error = errors[row.id];
    if (error) return error;
  }
  return null;
}

/**
 * Compares editable draft rows with the committed env object. Blank rows are
 * ignored; orphan rows (empty key with a value) and invalid/duplicate rows
 * count as unsaved edits even when they cannot be serialized yet.
 */
export function envDraftRowsDirty(
  rows: readonly EnvRow[],
  committed: Record<string, string> | undefined,
): boolean {
  const draft = rows
    .filter((row) => row.key.trim() !== "" || row.value !== "")
    .map((row) => [row.key.trim(), row.value] as const);
  const saved = Object.entries(committed ?? {}).map(([key, value]) => [key, String(value)] as const);
  if (draft.length !== saved.length) return true;
  return draft.some(([key, value], index) => key !== saved[index]?.[0] || value !== saved[index]?.[1]);
}

function stableEnvKey(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return JSON.stringify(
    Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function EnvVarsEditor({
  value,
  onChange,
  onValidationChange,
  readOnly = false,
  rows: controlledRows,
  onRowsChange,
}: {
  value: Record<string, string> | undefined;
  onChange: (next: Record<string, string> | undefined) => void;
  onValidationChange?: (hasError: boolean) => void;
  readOnly?: boolean;
  /** Optional controlled draft rows so orphan/duplicate rows survive tab switches. */
  rows?: EnvRow[];
  onRowsChange?: (nextRows: EnvRow[]) => void;
}) {
  const [innerRows, setInnerRows] = useState<EnvRow[]>(() => rowsFromEnv(value));
  const [innerSyncedKey, setInnerSyncedKey] = useState<string>(() => stableEnvKey(value));
  const [innerEmittedKey, setInnerEmittedKey] = useState<string>(() => stableEnvKey(value));
  const isControlled = onRowsChange !== undefined;
  const rows = controlledRows ?? innerRows;
  const lastEmittedRef = useRef<string>(stableEnvKey(value));
  const incomingKey = stableEnvKey(value);

  if (!isControlled && incomingKey !== innerSyncedKey) {
    setInnerSyncedKey(incomingKey);
    if (incomingKey !== innerEmittedKey) {
      setInnerEmittedKey(incomingKey);
      setInnerRows(rowsFromEnv(value));
    }
  }

  useEffect(() => {
    if (!isControlled) return;
    if (incomingKey === lastEmittedRef.current) return;
    lastEmittedRef.current = incomingKey;
    onRowsChange(rowsFromEnv(value));
  }, [incomingKey, isControlled, onRowsChange, value]);

  const setRows = (nextOrUpdater: EnvRow[] | ((current: EnvRow[]) => EnvRow[])) => {
    const next = typeof nextOrUpdater === "function" ? nextOrUpdater(rows) : nextOrUpdater;
    if (onRowsChange) {
      onRowsChange(next);
    } else {
      setInnerRows(next);
    }
  };

  const errors = validateEnvRows(rows);
  const firstErrorRowId = rows.find((row) => errors[row.id] !== undefined)?.id ?? null;
  const hasError = firstErrorRowId !== null;

  useEffect(() => {
    onValidationChange?.(hasError);
  }, [hasError, onValidationChange]);

  function commit(nextRows: EnvRow[]) {
    setRows(nextRows);
    const nextErrors = validateEnvRows(nextRows);
    const hasDuplicate = Object.values(nextErrors).some((msg) =>
      msg.startsWith("Duplicate key "),
    );
    // Avoid silently dropping a duplicate value into config.env while live row
    // validation errors block Save draft and Publish version.
    if (hasDuplicate) return;
    const nextEnv = envFromRows(nextRows);
    const nextKey = stableEnvKey(nextEnv);
    lastEmittedRef.current = nextKey;
    if (!isControlled) {
      setInnerEmittedKey(nextKey);
    }
    onChange(nextEnv);
  }

  function updateRow(id: string, partial: Partial<Pick<EnvRow, "key" | "value">>) {
    commit(rows.map((row) => (row.id === id ? { ...row, ...partial } : row)));
  }

  function removeRow(id: string) {
    commit(rows.filter((row) => row.id !== id));
  }

  function addRow() {
    setRows([...rows, { id: createRowId(), key: "", value: "" }]);
  }

  function handleKeyPaste(event: ClipboardEvent<HTMLInputElement>, rowId: string) {
    if (readOnly) return;
    const text = event.clipboardData.getData("text/plain");
    if (!text || !text.includes("=")) return;
    const entries = parseEnvText(text);
    if (entries.length === 0) return;

    event.preventDefault();
    const index = rows.findIndex((row) => row.id === rowId);
    if (index < 0) return;
    const inserted = entries.map(([key, val]) => ({
      id: createRowId(),
      key,
      value: val,
    }));
    const nextRows = [
      ...rows.slice(0, index),
      ...inserted,
      ...rows.slice(index + 1),
    ];
    commit(nextRows);
  }

  return (
    <div className="env-kv-editor" data-testid="env-kv-editor">
      {rows.length === 0 ? (
        <span className="inspector-hint">No environment variables configured.</span>
      ) : (
        <div className="env-kv-editor__list">
          {rows.map((row, index) => {
            const error = errors[row.id];
            const labelPrefix = row.key.trim() || `variable ${index + 1}`;
            return (
              <div
                key={row.id}
                className="env-kv-editor__item"
                data-testid={`env-kv-row-${index}`}
              >
                <div className="env-kv-editor__row">
                  <Input
                    value={row.key}
                    disabled={readOnly}
                    placeholder="KEY"
                    aria-label={`Environment key ${index + 1}`}
                    aria-invalid={error ? "true" : undefined}
                    data-focus-target={row.id === firstErrorRowId ? "true" : undefined}
                    status={error ? "error" : undefined}
                    spellCheck={false}
                    className="env-kv-editor__key font-mono text-xs"
                    onPaste={(event) => handleKeyPaste(event, row.id)}
                    onChange={(event) => updateRow(row.id, { key: event.target.value })}
                  />
                  <Input
                    value={row.value}
                    disabled={readOnly}
                    placeholder="value or {{ var.secret }}"
                    aria-label={`Environment value ${index + 1}`}
                    spellCheck={false}
                    className="env-kv-editor__value font-mono text-xs"
                    onChange={(event) => updateRow(row.id, { value: event.target.value })}
                  />
                  <Button
                    size="small"
                    type="text"
                    danger
                    disabled={readOnly}
                    className="env-kv-editor__remove"
                    aria-label={`Remove ${labelPrefix}`}
                    title={`Remove ${labelPrefix}`}
                    onClick={() => removeRow(row.id)}
                    icon={<Trash2 aria-hidden="true" />}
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
        data-testid="env-kv-add"
        icon={<Plus aria-hidden="true" />}
        onClick={addRow}
      >
        Add variable
      </Button>
    </div>
  );
}
