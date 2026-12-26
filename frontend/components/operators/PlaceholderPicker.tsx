"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Lock, Search } from "lucide-react";
import {
  variableScopeBadgeLabel,
  type PlaceholderCatalog,
  type PlaceholderEntry,
  type XcomKeySuggestion,
} from "@/lib/placeholderCatalog";

const PYTHON_OPERATORS = new Set(["python", "python_branch", "python_sensor"]);

export type TemplateFieldContextValue = {
  readonly catalog: PlaceholderCatalog;
  readonly operator: string;
  readonly readOnly: boolean;
};

const TemplateFieldContext = createContext<TemplateFieldContextValue | null>(null);

export function TemplateFieldProvider({
  catalog,
  operator,
  readOnly,
  children,
}: TemplateFieldContextValue & { children: ReactNode }) {
  const value = useMemo<TemplateFieldContextValue>(
    () => ({ catalog, operator, readOnly }),
    [catalog, operator, readOnly],
  );
  return (
    <TemplateFieldContext.Provider value={value}>
      {children}
    </TemplateFieldContext.Provider>
  );
}

export function useTemplateFieldContext(): TemplateFieldContextValue | null {
  return useContext(TemplateFieldContext);
}

export type SavedEditableTarget =
  | {
      kind: "input";
      el: HTMLInputElement | HTMLTextAreaElement;
      start: number;
      end: number;
    }
  | {
      kind: "contenteditable";
      el: HTMLElement;
      range: Range | null;
    };

const EDITABLE_SELECTOR =
  'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([role="combobox"]):not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly]), [contenteditable="true"]';

function isContentEditableElement(el: HTMLElement): boolean {
  const attr = el.getAttribute("contenteditable");
  if (attr === "false" || el.contentEditable === "false") return false;
  return (
    el.isContentEditable ||
    attr === "true" ||
    attr === "" ||
    el.contentEditable === "true" ||
    el.contentEditable === ""
  );
}

export function isEditableTarget(node: EventTarget | null): node is HTMLInputElement | HTMLTextAreaElement | HTMLElement {
  if (!(node instanceof HTMLElement)) return false;
  if (node.closest('[data-placeholder-picker-popover]')) return false;
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
    if (node.disabled || node.readOnly) return false;
    if (node instanceof HTMLInputElement) {
      if (node.type === "hidden" || node.type === "checkbox" || node.type === "radio") return false;
      if (node.getAttribute("role") === "combobox") return false;
    }
    return true;
  }
  return isContentEditableElement(node);
}

export function snapshotEditableTarget(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLElement,
): SavedEditableTarget {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const len = el.value.length;
    const start = el.selectionStart ?? len;
    const end = el.selectionEnd ?? start;
    return { kind: "input", el, start, end };
  }
  const selection = window.getSelection();
  let range: Range | null = null;
  if (selection && selection.rangeCount > 0) {
    const candidate = selection.getRangeAt(0);
    if (el.contains(candidate.commonAncestorContainer)) {
      range = candidate.cloneRange();
    }
  }
  return { kind: "contenteditable", el, range };
}

export function findFallbackEditable(container: HTMLElement | null): SavedEditableTarget | null {
  if (!container) return null;
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(EDITABLE_SELECTOR)).filter(
    (el) => !el.closest("[data-placeholder-picker-popover]"),
  );
  if (candidates.length === 0) return null;
  const target = candidates[0]!;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const len = target.value.length;
    return { kind: "input", el: target, start: len, end: len };
  }
  return { kind: "contenteditable", el: target, range: null };
}

/**
 * Insert a placeholder string at the exact saved cursor/selection position of
 * a controlled React `<input>`, `<textarea>`, or `contentEditable` element,
 * dispatching an `input` event so React state and dirty tracking update.
 */
export function insertIntoEditableTarget(
  target: SavedEditableTarget | null,
  container: HTMLElement | null,
  text: string,
): boolean {
  const live =
    target && target.el.isConnected ? target : findFallbackEditable(container);
  if (!live) return false;

  if (live.kind === "input") {
    const { el } = live;
    if (el.disabled || el.readOnly) return false;
    const value = el.value;
    const start = Math.max(0, Math.min(live.start, value.length));
    const end = Math.max(start, Math.min(live.end, value.length));
    const nextValue = value.slice(0, start) + text + value.slice(end);
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, nextValue);
    else el.value = nextValue;

    const caret = start + text.length;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.focus();
    try {
      el.setSelectionRange(caret, caret);
    } catch {
      // Some input types (e.g. email/number) throw on setSelectionRange.
    }
    return true;
  }

  const { el } = live;
  if (!isContentEditableElement(el)) return false;
  el.focus();
  const selection = window.getSelection();
  if (selection) {
    let range = live.range;
    if (!range || !el.contains(range.commonAncestorContainer)) {
      range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
    }
    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);
    const after = document.createRange();
    after.setStartAfter(textNode);
    after.collapse(true);
    selection.removeAllRanges();
    selection.addRange(after);
  } else {
    el.appendChild(document.createTextNode(text));
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

export function computePlaceholderPopoverPosition(
  anchor: Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width">,
  popoverSize: { width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
): { top: number; left: number; maxHeight: number; placement: "top" | "bottom" } {
  const margin = 12;
  const gap = 6;
  const maxWidth = Math.max(220, viewportWidth - margin * 2);
  const width = Math.min(popoverSize.width || 400, maxWidth);
  const desiredHeight = Math.min(popoverSize.height || 520, Math.max(180, viewportHeight - margin * 2));

  let left = anchor.right - width;
  left = Math.max(margin, Math.min(left, viewportWidth - width - margin));

  const spaceBelow = Math.max(0, viewportHeight - anchor.bottom - margin - gap);
  const spaceAbove = Math.max(0, anchor.top - margin - gap);

  let placement: "top" | "bottom" = "bottom";
  let availableHeight = spaceBelow;
  if (spaceBelow < Math.min(desiredHeight, 360) && spaceAbove > spaceBelow) {
    placement = "top";
    availableHeight = spaceAbove;
  }

  const maxHeight = Math.max(160, Math.min(560, availableHeight || viewportHeight - margin * 2));
  const usedHeight = Math.min(popoverSize.height || maxHeight, maxHeight);

  let top = placement === "bottom" ? anchor.bottom + gap : anchor.top - gap - usedHeight;
  top = Math.max(margin, Math.min(top, Math.max(margin, viewportHeight - usedHeight - margin)));

  return { top, left, maxHeight, placement };
}

type MacroEntry = Extract<PlaceholderEntry, { kind: "macro" }>;
type InputEntry = Extract<PlaceholderEntry, { kind: "input" }>;
type VariableEntry = Extract<PlaceholderEntry, { kind: "variable" }>;
type XcomEntry = Extract<PlaceholderEntry, { kind: "xcom" }>;

type FilteredGroups = {
  macros: MacroEntry[];
  inputs: InputEntry[];
  variables: VariableEntry[];
  xcom: Array<{ entry: XcomEntry; keys: readonly XcomKeySuggestion[] }>;
};

export function filterPlaceholderGroups(
  catalog: PlaceholderCatalog,
  query: string,
  isPythonCode: boolean,
): FilteredGroups {
  const needle = query.trim().toLowerCase();
  const macros: MacroEntry[] = [];
  const inputs: InputEntry[] = [];
  const variables: VariableEntry[] = [];
  const xcom: Array<{ entry: XcomEntry; keys: readonly XcomKeySuggestion[] }> = [];

  for (const entry of catalog.entries) {
    switch (entry.kind) {
      case "macro": {
        const syntax = `{{ ${entry.name} }}`;
        if (
          !needle ||
          entry.name.toLowerCase().includes(needle) ||
          syntax.toLowerCase().includes(needle) ||
          entry.description.toLowerCase().includes(needle) ||
          entry.sample.toLowerCase().includes(needle)
        ) {
          macros.push(entry);
        }
        break;
      }
      case "input": {
        const syntax = `{{ input.${entry.name} }}`;
        if (
          !needle ||
          entry.name.toLowerCase().includes(needle) ||
          syntax.toLowerCase().includes(needle) ||
          (entry.inputType?.toLowerCase().includes(needle) ?? false)
        ) {
          inputs.push(entry);
        }
        break;
      }
      case "variable": {
        const syntax = `{{ var.${entry.name} }}`;
        const pySyntax = `taskops.variable("${entry.name}")`;
        const scopeLabel = entry.scope
          ? variableScopeBadgeLabel({ scope: entry.scope, teamName: entry.teamName ?? null })
          : "";
        if (
          !needle ||
          entry.name.toLowerCase().includes(needle) ||
          syntax.toLowerCase().includes(needle) ||
          (isPythonCode && pySyntax.toLowerCase().includes(needle)) ||
          scopeLabel.toLowerCase().includes(needle) ||
          (entry.isSecret && "secret".includes(needle)) ||
          (entry.description?.toLowerCase().includes(needle) ?? false)
        ) {
          variables.push(entry);
        }
        break;
      }
      case "xcom": {
        const allKeys = entry.suggestedKeys ?? [{ key: "value", description: "Custom key printed via XCOM JSON" }];
        if (!needle) {
          xcom.push({ entry, keys: allKeys });
          break;
        }
        const nodeMatches =
          entry.nodeId.toLowerCase().includes(needle) ||
          (entry.displayName?.toLowerCase().includes(needle) ?? false) ||
          (entry.operator?.toLowerCase().includes(needle) ?? false);
        const matchingKeys = allKeys.filter((item) => {
          const syntax = `{{ xcom.${entry.nodeId}.${item.key} }}`;
          const pySyntax = `taskops.xcom("${entry.nodeId}", "${item.key}")`;
          return (
            item.key.toLowerCase().includes(needle) ||
            item.description.toLowerCase().includes(needle) ||
            syntax.toLowerCase().includes(needle) ||
            (isPythonCode && pySyntax.toLowerCase().includes(needle))
          );
        });
        if (nodeMatches) {
          xcom.push({ entry, keys: allKeys });
        } else if (matchingKeys.length > 0) {
          xcom.push({ entry, keys: matchingKeys });
        }
        break;
      }
    }
  }

  return { macros, inputs, variables, xcom };
}

export function PlaceholderPicker({
  label,
  catalog,
  operator,
  readOnly = false,
  sourceCode = false,
  onBeforeOpen,
  onInsert,
  getPortalContainer,
}: {
  label: string;
  catalog: PlaceholderCatalog;
  operator?: string;
  readOnly?: boolean;
  /** True when attached to a CodeMirror source editor (`code` / `sql` / `command`). */
  sourceCode?: boolean;
  /** Snapshot active cursor position right before focus moves to the trigger button. */
  onBeforeOpen?: () => void;
  /** Insert the chosen expression at the active cursor position. */
  onInsert: (expression: string) => void;
  /** Optional portal host getter (e.g. expanded SourceEditor modal layer when body siblings are inert). */
  getPortalContainer?: () => HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const popoverId = useId();

  const isPythonCode = sourceCode && Boolean(operator && PYTHON_OPERATORS.has(operator));

  const groups = useMemo(
    () => filterPlaceholderGroups(catalog, query, isPythonCode),
    [catalog, query, isPythonCode],
  );

  const hasInputsInCatalog = useMemo(
    () => catalog.entries.some((entry) => entry.kind === "input"),
    [catalog],
  );
  const hasVariablesInCatalog = useMemo(
    () => catalog.entries.some((entry) => entry.kind === "variable"),
    [catalog],
  );
  const hasXcomInCatalog = useMemo(
    () => catalog.entries.some((entry) => entry.kind === "xcom"),
    [catalog],
  );

  const totalShown =
    groups.macros.length + groups.inputs.length + groups.variables.length + groups.xcom.length;

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const anchor = trigger.getBoundingClientRect();
    const popRect = popoverRef.current?.getBoundingClientRect();
    const next = computePlaceholderPopoverPosition(
      anchor,
      { width: popRect?.width ?? 400, height: popRect?.height ?? 520 },
      window.innerWidth,
      window.innerHeight,
    );
    setPosition((prev) =>
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.maxHeight === next.maxHeight
        ? prev
        : { top: next.top, left: next.left, maxHeight: next.maxHeight },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, query, totalShown, updatePosition]);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus({ preventScroll: true });
    function onScrollOrResize(event: Event) {
      if (
        event.type === "scroll" &&
        event.target instanceof Node &&
        popoverRef.current?.contains(event.target)
      ) {
        return;
      }
      updatePosition();
    }
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
      setQuery("");
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setOpen(false);
      setQuery("");
      triggerRef.current?.focus({ preventScroll: true });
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
  }, [open, updatePosition]);

  if (readOnly) return null;

  function choose(expression: string) {
    setOpen(false);
    setQuery("");
    onInsert(expression);
  }

  const missingTips: string[] = [];
  if (!hasInputsInCatalog) missingTips.push("run inputs");
  if (!hasVariablesInCatalog) missingTips.push("variables");
  if (!hasXcomInCatalog) missingTips.push("upstream XCom nodes");

  const shownPos = position ?? { top: 0, left: 0, maxHeight: 360 };
  const mountTarget = open
    ? (getPortalContainer?.() ?? (typeof document !== "undefined" ? document.body : null))
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="inspector-placeholder-trigger"
        data-testid="placeholder-picker-trigger"
        aria-label={`Insert placeholder into ${label}`}
        title={`Insert placeholder into ${label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onMouseDown={(event) => {
          event.preventDefault();
          onBeforeOpen?.();
        }}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => {
            if (!current) {
              setQuery("");
              return true;
            }
            return false;
          });
        }}
      >
        {"{x}"}
      </button>
      {open && mountTarget
        ? createPortal(
            <div
              ref={popoverRef}
              id={popoverId}
              role="dialog"
              aria-label={`Insert placeholder into ${label}`}
              data-testid="placeholder-picker-popover"
              data-placeholder-picker-popover=""
              className="placeholder-picker-popover"
              style={{
                top: shownPos.top,
                left: shownPos.left,
                maxHeight: shownPos.maxHeight,
                visibility: position ? "visible" : "hidden",
              }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <div className="placeholder-picker-popover__search">
                <Search className="placeholder-picker-popover__search-icon" aria-hidden="true" />
                <input
                  ref={searchRef}
                  type="text"
                  className="placeholder-picker-popover__search-input"
                  data-testid="placeholder-picker-search"
                  aria-label="Search placeholders"
                  placeholder="Search macros, inputs, vars, XCom…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>

              {isPythonCode ? (
                <div
                  className="placeholder-picker-popover__python-tip"
                  data-testid="placeholder-picker-python-tip"
                >
                  In Python code, <code>taskops.variable()</code> / <code>taskops.xcom()</code> is
                  recommended for secrets and typed values.
                </div>
              ) : null}

              <div className="placeholder-picker-popover__body">
                {totalShown === 0 ? (
                  <p className="placeholder-picker-popover__empty">
                    No matching placeholders.
                  </p>
                ) : (
                  <>
                    {groups.macros.length > 0 ? (
                      <section
                        className="placeholder-picker-popover__group"
                        data-testid="placeholder-group-macros"
                        aria-label="Date & Run"
                      >
                        <div className="placeholder-picker-popover__group-title">
                          Date &amp; Run
                        </div>
                        <div className="placeholder-picker-popover__macro-grid">
                          {groups.macros.map((entry) => {
                            const syntax = `{{ ${entry.name} }}`;
                            return (
                              <button
                                key={`macro:${entry.name}`}
                                type="button"
                                className="placeholder-picker-popover__macro-item"
                                title={`${entry.description} (e.g. ${entry.sample})`}
                                onClick={() => choose(syntax)}
                              >
                                <code className="placeholder-picker-popover__code">{syntax}</code>
                                <span className="placeholder-picker-popover__desc">
                                  {entry.sample}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </section>
                    ) : null}

                    {groups.inputs.length > 0 ? (
                      <section
                        className="placeholder-picker-popover__group"
                        data-testid="placeholder-group-inputs"
                        aria-label="Run Inputs"
                      >
                        <div className="placeholder-picker-popover__group-title">
                          Run Inputs
                        </div>
                        {groups.inputs.map((entry) => {
                          const syntax = `{{ input.${entry.name} }}`;
                          return (
                            <button
                              key={`input:${entry.name}`}
                              type="button"
                              className="placeholder-picker-popover__item"
                              onClick={() => choose(syntax)}
                            >
                              <div className="placeholder-picker-popover__item-main">
                                <code className="placeholder-picker-popover__code">{syntax}</code>
                                {entry.inputType ? (
                                  <span className="placeholder-picker-popover__badge is-type">
                                    {entry.inputType}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                          );
                        })}
                      </section>
                    ) : null}

                    {groups.variables.length > 0 ? (
                      <section
                        className="placeholder-picker-popover__group"
                        data-testid="placeholder-group-variables"
                        aria-label="Variables"
                      >
                        <div className="placeholder-picker-popover__group-title">
                          Variables
                        </div>
                        {groups.variables.map((entry) => {
                          const tplSyntax = `{{ var.${entry.name} }}`;
                          const pySyntax = `taskops.variable("${entry.name}")`;
                          const scopeLabel = entry.scope
                            ? variableScopeBadgeLabel({
                                scope: entry.scope,
                                teamName: entry.teamName ?? null,
                              })
                            : null;
                          if (isPythonCode) {
                            return (
                              <div
                                key={`var:${entry.name}`}
                                className="placeholder-picker-popover__var-row"
                              >
                                <button
                                  type="button"
                                  className="placeholder-picker-popover__item is-flex"
                                  title="Insert Python SDK call (recommended for secrets)"
                                  onClick={() => choose(pySyntax)}
                                >
                                  <div className="placeholder-picker-popover__item-main">
                                    <code className="placeholder-picker-popover__code">
                                      {pySyntax}
                                    </code>
                                    <span className="placeholder-picker-popover__badges">
                                      {scopeLabel ? (
                                        <span
                                          className={`placeholder-picker-popover__badge is-${entry.scope}`}
                                        >
                                          {scopeLabel}
                                        </span>
                                      ) : null}
                                      {entry.isSecret ? (
                                        <span className="placeholder-picker-popover__badge is-secret">
                                          <Lock aria-hidden="true" />
                                          Secret
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
                                  {entry.description ? (
                                    <span className="placeholder-picker-popover__desc">
                                      {entry.description}
                                    </span>
                                  ) : null}
                                </button>
                                <button
                                  type="button"
                                  className="placeholder-picker-popover__alt-btn"
                                  title={`Insert ${tplSyntax}`}
                                  aria-label={`Insert ${tplSyntax}`}
                                  onClick={() => choose(tplSyntax)}
                                >
                                  {"{{ }}"}
                                </button>
                              </div>
                            );
                          }
                          return (
                            <button
                              key={`var:${entry.name}`}
                              type="button"
                              className="placeholder-picker-popover__item"
                              onClick={() => choose(tplSyntax)}
                            >
                              <div className="placeholder-picker-popover__item-main">
                                <code className="placeholder-picker-popover__code">
                                  {tplSyntax}
                                </code>
                                <span className="placeholder-picker-popover__badges">
                                  {scopeLabel ? (
                                    <span
                                      className={`placeholder-picker-popover__badge is-${entry.scope}`}
                                    >
                                      {scopeLabel}
                                    </span>
                                  ) : null}
                                  {entry.isSecret ? (
                                    <span className="placeholder-picker-popover__badge is-secret">
                                      <Lock aria-hidden="true" />
                                      Secret
                                    </span>
                                  ) : null}
                                </span>
                              </div>
                              {entry.description ? (
                                <span className="placeholder-picker-popover__desc">
                                  {entry.description}
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </section>
                    ) : null}

                    {groups.xcom.length > 0 ? (
                      <section
                        className="placeholder-picker-popover__group"
                        data-testid="placeholder-group-xcom"
                        aria-label="Upstream XCom"
                      >
                        <div className="placeholder-picker-popover__group-title">
                          Upstream XCom
                        </div>
                        {groups.xcom.map(({ entry, keys }) => {
                          const nodeLabel = entry.displayName || entry.nodeId;
                          return (
                            <div
                              key={`xcom:${entry.nodeId}`}
                              className="placeholder-picker-popover__xcom-node"
                            >
                              <div className="placeholder-picker-popover__xcom-header">
                                <span className="placeholder-picker-popover__xcom-name">
                                  {nodeLabel}
                                </span>
                                <span className="placeholder-picker-popover__xcom-meta">
                                  {entry.displayName ? `${entry.nodeId}` : ""}
                                  {entry.displayName && entry.operator ? " · " : ""}
                                  {entry.operator ?? ""}
                                </span>
                              </div>
                              <div className="placeholder-picker-popover__xcom-keys">
                                {keys.map((suggestion) => {
                                  const tplSyntax = `{{ xcom.${entry.nodeId}.${suggestion.key} }}`;
                                  const pySyntax = `taskops.xcom("${entry.nodeId}", "${suggestion.key}")`;
                                  if (isPythonCode) {
                                    return (
                                      <div
                                        key={`${entry.nodeId}:${suggestion.key}`}
                                        className="placeholder-picker-popover__var-row"
                                      >
                                        <button
                                          type="button"
                                          className="placeholder-picker-popover__item is-flex"
                                          title={suggestion.description}
                                          onClick={() => choose(pySyntax)}
                                        >
                                          <code className="placeholder-picker-popover__code">
                                            {pySyntax}
                                          </code>
                                          <span className="placeholder-picker-popover__desc">
                                            {suggestion.description}
                                          </span>
                                        </button>
                                        <button
                                          type="button"
                                          className="placeholder-picker-popover__alt-btn"
                                          title={`Insert ${tplSyntax}`}
                                          aria-label={`Insert ${tplSyntax}`}
                                          onClick={() => choose(tplSyntax)}
                                        >
                                          {"{{ }}"}
                                        </button>
                                      </div>
                                    );
                                  }
                                  return (
                                    <button
                                      key={`${entry.nodeId}:${suggestion.key}`}
                                      type="button"
                                      className="placeholder-picker-popover__item"
                                      title={suggestion.description}
                                      onClick={() => choose(tplSyntax)}
                                    >
                                      <code className="placeholder-picker-popover__code">
                                        {tplSyntax}
                                      </code>
                                      <span className="placeholder-picker-popover__desc">
                                        {suggestion.description}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </section>
                    ) : null}

                    {!query.trim() && missingTips.length > 0 ? (
                      <p
                        className="placeholder-picker-popover__hint"
                        data-testid="placeholder-picker-empty-hint"
                      >
                        {`No ${missingTips.join(", ")} available yet.`}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
            </div>,
            mountTarget,
          )
        : null}
    </>
  );
}
