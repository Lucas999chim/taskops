"use client";

import { Button, Input, Select } from "@/components/ui/kit";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronRight, CircleHelp, Zap } from "lucide-react";
import { matchingConnection, type NamedConnection } from "@/lib/connectionCatalog";
import { connectionEmptyHint, connectionFailedHint } from "@/lib/editorAccess";
import {
  operatorLabel,
  timeoutFieldText,
  timeoutInputValue,
  timeoutSecondsError,
  timeoutSecondsHint,
} from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { operatorAccent } from "@/lib/operatorVisuals";
import { useInspectorValidation } from "@/components/operators/NodeValidationContext";

export type InspectorTab = "config" | "advanced";

export function InspectorHeader({
  node,
  accentKind = null,
  onTryRun,
  onOpenGuide,
  trying,
  tryHint,
}: {
  node: OperatorFlowNode;
  /** Catalog kind for custom plugins so branch plugins match their canvas accent. */
  accentKind?: "standard" | "branch" | "sensor" | null;
  onTryRun?: () => void;
  onOpenGuide?: () => void;
  trying: boolean;
  tryHint?: string;
}) {
  const accent = operatorAccent(node.data.operator, accentKind);
  const label = operatorLabel(node.data.operator);
  const nodeId = `ID ${node.id}`;
  return (
    <div className="inspector-header">
      <div className="inspector-header__title min-w-0 flex-1">
        <span
          className="inspector-header__stripe"
          style={{ background: accent }}
          data-testid="inspector-header-stripe"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div className="inspector-header__name" title={label}>
            {label}
          </div>
          <span className="inspector-header__id" title={nodeId}>
            {nodeId}
          </span>
        </div>
      </div>
      <div className="inspector-header__actions shrink-0">
        {onOpenGuide ? (
          <Button
            size="small"
            onClick={onOpenGuide}
            title="Open the operator guide for this tab"
            data-testid="inspector-guide-button"
          >
            <CircleHelp aria-hidden="true" />? Guide
          </Button>
        ) : null}
        {onTryRun ? (
          <Button
            type="primary"
            size="small"
            className="inspector-header__try"
            data-testid="inspector-try-button"
            loading={trying}
            onClick={onTryRun}
          >
            <Zap aria-hidden="true" />
            Test this node
          </Button>
        ) : null}
      </div>
      {onTryRun && tryHint ? <p className="inspector-hint inspector-header__hint">{tryHint}</p> : null}
    </div>
  );
}

export function InspectorTabButton({
  active,
  onClick,
  hasError = false,
  children,
}: {
  active: boolean;
  onClick: () => void;
  hasError?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-tab-error={hasError ? "true" : undefined}
      className={`inspector-tab${active ? " is-active" : ""}`}
      onClick={onClick}
    >
      {children}
      {hasError ? (
        <span className="inspector-tab__error-dot" data-testid="inspector-tab-error-dot" aria-hidden="true" />
      ) : null}
    </button>
  );
}

export function Block({
  title,
  children,
  defaultOpen = true,
  hasError = false,
  fieldNames,
  testId,
}: {
  title: string;
  children: ReactNode;
  /** Whether the section starts expanded when there are no errors or focus targets. */
  defaultOpen?: boolean;
  /** Show an error indicator on the header and auto-expand when it becomes true. */
  hasError?: boolean;
  /** Field names contained inside this section for validation dot and focus auto-expand. */
  fieldNames?: readonly string[];
  testId?: string;
}) {
  const validation = useInspectorValidation();
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const contextHasError = Boolean(
    fieldNames?.some((name) => Boolean(validation?.errorFor(name))),
  );
  const showError = Boolean(!validation?.readOnly && (hasError || contextHasError));
  const focusField = validation?.focusField ?? null;
  const focusMatches = Boolean(
    focusField && fieldNames?.includes(focusField.field),
  );
  const focusToken = focusMatches ? focusField!.token : null;

  const [open, setOpen] = useState(() => defaultOpen || showError || focusMatches);
  const [prevFocusToken, setPrevFocusToken] = useState<number | null>(focusToken);
  const [prevShowError, setPrevShowError] = useState(showError);

  if (focusToken !== null && focusToken !== prevFocusToken) {
    setPrevFocusToken(focusToken);
    if (!open) setOpen(true);
  } else if (focusToken === null && prevFocusToken !== null) {
    setPrevFocusToken(null);
  }

  if (showError !== prevShowError) {
    setPrevShowError(showError);
    if (showError && !open) setOpen(true);
  }

  return (
    <section
      className={`inspector-block${open ? " is-open" : " is-collapsed"}`}
      data-expanded={open ? "true" : "false"}
      data-testid={testId}
    >
      <button
        type="button"
        className="inspector-block__header"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="inspector-block__header-main">
          <ChevronRight
            className={`inspector-block__chevron${open ? " is-open" : ""}`}
            aria-hidden="true"
          />
          <span className="inspector-block__title">{title}</span>
          {showError && !open ? (
            <span
              className="inspector-block__error-dot"
              data-testid="inspector-block-error-dot"
              aria-label="Section has validation errors"
            />
          ) : null}
        </span>
      </button>
      {open ? (
        <div id={panelId} className="inspector-block__body">
          {children}
        </div>
      ) : null}
    </section>
  );
}

export function Fields({ readOnly, children }: { readOnly: boolean; children: ReactNode }) {
  return (
    <div inert={readOnly ? true : undefined} className="inspector-fields">
      {children}
    </div>
  );
}

export function ResourceSelect({
  label,
  saved,
  rows,
  failed,
  loading = false,
  canManageConnections = false,
  onPick,
  required = false,
  error,
  fieldName,
}: {
  label: string;
  saved: string;
  rows: readonly NamedConnection[];
  failed: boolean;
  loading?: boolean;
  canManageConnections?: boolean;
  onPick: (id: string) => void;
  required?: boolean;
  error?: string;
  fieldName?: string;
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
    ? connectionFailedHint(canManageConnections)
    : options.length === 0 && !loading
      ? connectionEmptyHint(canManageConnections)
      : undefined;
  return (
    <Field label={label} hint={hint} required={required} error={error} fieldName={fieldName}>
      <Select
        showSearch
        optionFilterProp="label"
        allowClear
        loading={loading}
        style={{ width: "100%" }}
        value={matched ? matched.id : current || undefined}
        options={options}
        onChange={(next) => onPick(typeof next === "string" ? next : "")}
      />
    </Field>
  );
}

export function TimeoutSecondsField({
  value,
  readOnly,
  onChange,
}: {
  value: unknown;
  readOnly: boolean;
  onChange: (value: number | string | null | undefined) => void;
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
  const errorMessage = error
    ? "Timeout must be a number between 0 and 86400 seconds."
    : null;

  function commit(nextText: string) {
    setText(nextText);
    const parsed = timeoutInputValue(nextText);
    stored.current = parsed.value;
    onChange(parsed.value);
  }

  function normalize() {
    const parsed = timeoutInputValue(text);
    if (parsed.error === null) {
      setText(parsed.value === undefined || parsed.value === null ? "" : String(parsed.value));
    }
  }

  return (
    <Field
      label="Timeout (seconds)"
      fieldName="timeout_seconds"
      hint={timeoutSecondsHint(value)}
      error={
        errorMessage ? (
          <>
            {errorMessage}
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
          disabled={readOnly || value === null}
          onClick={() => commit("")}
        >
          Clear
        </Button>
      </div>
    </Field>
  );
}

export function FieldError({ fieldName }: { fieldName: string }) {
  const validation = useInspectorValidation();
  const message = validation?.errorFor(fieldName);
  if (!message) return null;
  return (
    <span className="inspector-error" role="alert">
      {message}
    </span>
  );
}

export function Field({
  label,
  hint,
  error,
  required = false,
  fieldName,
  templateable = false,
  children,
}: {
  label: string;
  hint?: string;
  error?: ReactNode;
  required?: boolean;
  fieldName?: string;
  templateable?: boolean;
  children: ReactNode;
}) {
  const validation = useInspectorValidation();
  const contextError = fieldName ? validation?.errorFor(fieldName) : undefined;
  const shownError = error !== undefined ? error : contextError;
  return (
    <label
      className="inspector-field"
      data-field={fieldName}
      onBlurCapture={() => {
        if (fieldName) validation?.markTouched(fieldName);
      }}
    >
      <span className="inspector-label">
        {label}
        {required ? (
          <span className="inspector-required" aria-label="required">
            {" "}
            *
          </span>
        ) : null}
      </span>
      {children}
      {shownError ? (
        <span className="inspector-error" role="alert">
          {shownError}
        </span>
      ) : null}
      {hint ? <span className="inspector-hint">{hint}</span> : null}
      {templateable ? (
        <span className="inspector-hint">Supports {"{{ var }}"} templates.</span>
      ) : null}
    </label>
  );
}
