"use client";

import { Button, Input, InputNumber, Select, Switch } from "@/components/ui/kit";
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronRight, CircleHelp, HelpCircle, Zap } from "lucide-react";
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
import {
  PlaceholderPicker,
  insertIntoEditableTarget,
  isEditableTarget,
  snapshotEditableTarget,
  useTemplateFieldContext,
  type SavedEditableTarget,
} from "@/components/operators/PlaceholderPicker";

export type InspectorTab = "config" | "advanced";

const DIRECT_LABEL_CONTROLS = new Set<unknown>([
  Input,
  Input.TextArea,
  InputNumber,
  Select,
]);

export function computeHelpTipPosition(
  anchor: Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width">,
  popoverSize: { width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
): { top: number; left: number; placement: "top" | "bottom" } {
  const margin = 8;
  const gap = 6;
  const width = Math.min(popoverSize.width || 240, Math.max(120, viewportWidth - margin * 2));
  const height = popoverSize.height || 44;

  const anchorCenterX = anchor.left + anchor.width / 2;
  let left = anchorCenterX - width / 2;
  left = Math.max(margin, Math.min(left, viewportWidth - width - margin));

  const spaceAbove = anchor.top - margin - gap;
  const spaceBelow = viewportHeight - anchor.bottom - margin - gap;
  let placement: "top" | "bottom" = "top";
  let top = anchor.top - gap - height;
  if (spaceAbove < height && spaceBelow >= spaceAbove) {
    placement = "bottom";
    top = anchor.bottom + gap;
  }
  top = Math.max(margin, Math.min(top, Math.max(margin, viewportHeight - height - margin)));

  return { top, left, placement };
}

export function FieldHelpTip({
  label,
  content,
  extra,
}: {
  label: string;
  content?: string;
  extra?: string;
}) {
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const tooltipId = useId();
  const open = hoverOpen || pinned;
  const hasText = Boolean(content?.trim() || extra?.trim());
  const accessibleLabel = label.trim() ? `Help for ${label.trim()}` : "Field help";

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openOnHover = useCallback(() => {
    cancelClose();
    setHoverOpen(true);
  }, [cancelClose]);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHoverOpen(false);
    }, 120);
  }, [cancelClose]);

  useEffect(() => cancelClose, [cancelClose]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const anchor = trigger.getBoundingClientRect();
    const popRect = popoverRef.current?.getBoundingClientRect();
    const next = computeHelpTipPosition(
      anchor,
      { width: popRect?.width ?? 248, height: popRect?.height ?? 56 },
      window.innerWidth,
      window.innerHeight,
    );
    setPosition((prev) =>
      prev && prev.top === next.top && prev.left === next.left ? prev : { top: next.top, left: next.left },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, content, extra, updatePosition]);

  useEffect(() => {
    if (!open) return;
    function onScrollOrResize() {
      updatePosition();
    }
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      cancelClose();
      setHoverOpen(false);
      setPinned(false);
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // Intercept in window capture before OperatorGuideDrawer (document capture)
      // and React Flow (bubble) so Escape dismisses only this tooltip.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      cancelClose();
      setHoverOpen(false);
      setPinned(false);
    }
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onEscape, true);
    return () => {
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onEscape, true);
    };
  }, [open, cancelClose, updatePosition]);

  if (!hasText) return null;

  const shownPos = position ?? { top: 0, left: 0 };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="inspector-help-trigger"
        aria-label={accessibleLabel}
        title={`Help: ${label}`}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        data-testid="field-help-trigger"
        onMouseEnter={openOnHover}
        onMouseLeave={scheduleClose}
        onFocus={openOnHover}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (popoverRef.current?.contains(next)) return;
          cancelClose();
          setHoverOpen(false);
          setPinned(false);
        }}
        onClick={(event) => {
          event.stopPropagation();
          cancelClose();
          setPinned((current) => !current);
        }}
      >
        <HelpCircle aria-hidden="true" />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              id={tooltipId}
              role="tooltip"
              data-testid="field-help-popover"
              className="inspector-help-popover"
              style={{
                top: shownPos.top,
                left: shownPos.left,
                visibility: position ? "visible" : "hidden",
              }}
              onMouseEnter={openOnHover}
              onMouseLeave={scheduleClose}
            >
              {content ? <span>{content}</span> : null}
              {extra ? <span className="inspector-help-popover__extra">{extra}</span> : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export function FieldGrid({
  children,
  variant = "equal",
}: {
  children: ReactNode;
  variant?: "equal" | "method" | "timeout" | "select";
}) {
  const ratioClass =
    variant === "method"
      ? " is-ratio-method"
      : variant === "timeout"
        ? " is-ratio-timeout"
        : variant === "select"
          ? " is-ratio-select"
          : "";
  return <div className={`inspector-field-grid${ratioClass}`}>{children}</div>;
}

export function InlineToggleField({
  label,
  checked,
  onChange,
  hint,
  error,
  required = false,
  disabled = false,
  fieldName,
  templateable = false,
  ariaLabel,
  id,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: string;
  error?: ReactNode;
  required?: boolean;
  disabled?: boolean;
  fieldName?: string;
  templateable?: boolean;
  ariaLabel?: string;
  id?: string;
}) {
  const validation = useInspectorValidation();
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const contextError = fieldName ? validation?.errorFor(fieldName) : undefined;
  const shownError = error !== undefined ? error : contextError;
  const extraHint = templateable ? "Supports {{ var }} templates." : undefined;

  return (
    <div
      className={`inspector-toggle-row${disabled ? " is-disabled" : ""}`}
      data-field={fieldName}
      onBlurCapture={() => {
        if (fieldName) validation?.markTouched(fieldName);
      }}
    >
      <div className="inspector-toggle-row__meta">
        <div className="inspector-label-row">
          <label htmlFor={controlId} className="inspector-toggle-row__label" title={label}>
            {label}
            {required ? (
              <span className="inspector-required" aria-label="required">
                {" "}
                *
              </span>
            ) : null}
          </label>
          <FieldHelpTip label={label} content={hint} extra={extraHint} />
        </div>
        {shownError ? (
          <span className="inspector-error" role="alert">
            {shownError}
          </span>
        ) : null}
      </div>
      <Switch
        id={controlId}
        size="small"
        aria-label={ariaLabel}
        aria-required={required || undefined}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}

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
  summary,
  children,
  defaultOpen = true,
  hasError = false,
  fieldNames,
  testId,
}: {
  title: string;
  /** Concise right-aligned summary shown on the header when collapsed. */
  summary?: string;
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
  const errorDescId = `${baseId}-error`;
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

  const trimmedSummary = summary?.trim();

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
        aria-describedby={showError && !open ? errorDescId : undefined}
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
              aria-hidden="true"
            />
          ) : null}
        </span>
        {!open && trimmedSummary ? (
          <span
            className="inspector-block__summary"
            data-testid="inspector-block-summary"
            title={trimmedSummary}
          >
            {trimmedSummary}
          </span>
        ) : null}
      </button>
      {showError && !open ? (
        <span id={errorDescId} className="sr-only">
          Section has validation errors
        </span>
      ) : null}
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
  const inputId = useId();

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
      htmlFor={inputId}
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
          id={inputId}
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
          className="inspector-inline__clear"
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
  htmlFor,
  headerActions,
  children,
}: {
  label: string;
  hint?: string;
  error?: ReactNode;
  required?: boolean;
  fieldName?: string;
  templateable?: boolean;
  /** Optional explicit control id for linking `<label htmlFor>` inside composite layouts. */
  htmlFor?: string;
  /** Optional compact right-aligned actions on the label row (e.g. Raw JSON toggle). */
  headerActions?: ReactNode;
  children: ReactNode;
}) {
  const validation = useInspectorValidation();
  const templateCtx = useTemplateFieldContext();
  const fieldRef = useRef<HTMLDivElement>(null);
  const lastTargetRef = useRef<SavedEditableTarget | null>(null);
  const generatedControlId = useId();
  const contextError = fieldName ? validation?.errorFor(fieldName) : undefined;
  const shownError = error !== undefined ? error : contextError;
  const extraHint = templateable ? "Supports {{ var }} templates." : undefined;
  const showPlaceholderPicker =
    templateable &&
    templateCtx !== null &&
    !templateCtx.readOnly &&
    !validation?.readOnly;

  const rememberTarget = useCallback((eventTarget: EventTarget | null) => {
    if (!showPlaceholderPicker) return;
    if (isEditableTarget(eventTarget) && fieldRef.current?.contains(eventTarget)) {
      lastTargetRef.current = snapshotEditableTarget(eventTarget);
    }
  }, [showPlaceholderPicker]);

  const snapshotActiveTarget = useCallback(() => {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (active && isEditableTarget(active) && fieldRef.current?.contains(active)) {
      lastTargetRef.current = snapshotEditableTarget(active);
    }
  }, []);

  const handleInsertPlaceholder = useCallback((expression: string) => {
    insertIntoEditableTarget(lastTargetRef.current, fieldRef.current, expression);
  }, []);

  let resolvedHtmlFor = htmlFor;
  let renderedChild = children;
  if (!htmlFor && isValidElement(children) && DIRECT_LABEL_CONTROLS.has(children.type)) {
    const childElement = children as ReactElement<{ id?: string }>;
    if (childElement.props.id) {
      resolvedHtmlFor = childElement.props.id;
    } else {
      resolvedHtmlFor = generatedControlId;
      renderedChild = cloneElement(childElement, { id: generatedControlId });
    }
  }

  return (
    <div
      ref={fieldRef}
      className="inspector-field"
      data-field={fieldName}
      onFocusCapture={(event) => rememberTarget(event.target)}
      onMouseUpCapture={(event) => rememberTarget(event.target)}
      onKeyUpCapture={(event) => rememberTarget(event.target)}
      onSelectCapture={(event) => rememberTarget(event.target)}
      onBlurCapture={() => {
        if (fieldName) validation?.markTouched(fieldName);
      }}
    >
      <div className={headerActions ? "flex items-center justify-between gap-2" : "inspector-label-row"}>
        <div className="inspector-label-row">
          {resolvedHtmlFor ? (
            <label htmlFor={resolvedHtmlFor} className="inspector-label" title={label}>
              {label}
              {required ? (
                <span className="inspector-required" aria-label="required">
                  {" "}
                  *
                </span>
              ) : null}
            </label>
          ) : (
            <span className="inspector-label" title={label}>
              {label}
              {required ? (
                <span className="inspector-required" aria-label="required">
                  {" "}
                  *
                </span>
              ) : null}
            </span>
          )}
          <FieldHelpTip label={label} content={hint} extra={extraHint} />
          {showPlaceholderPicker && templateCtx ? (
            <PlaceholderPicker
              label={label}
              catalog={templateCtx.catalog}
              operator={templateCtx.operator}
              readOnly={false}
              onBeforeOpen={snapshotActiveTarget}
              onInsert={handleInsertPlaceholder}
            />
          ) : null}
        </div>
        {headerActions ? <div className="flex shrink-0 items-center gap-1">{headerActions}</div> : null}
      </div>
      {renderedChild}
      {shownError ? (
        <span className="inspector-error" role="alert">
          {shownError}
        </span>
      ) : null}
    </div>
  );
}