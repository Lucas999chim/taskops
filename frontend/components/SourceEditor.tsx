"use client";

import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import {
  HighlightStyle,
  indentUnit,
  StreamLanguage,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { Compartment, EditorState, Prec, RangeSetBuilder, Transaction } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  lineNumbers,
  placeholder as emptyDocument,
  ViewPlugin,
} from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Maximize2, Minimize2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import type { PlaceholderCatalog, PlaceholderEntry, SourceField } from "@/lib/placeholderCatalog";
import {
  PlaceholderPicker,
  useTemplateFieldContext,
} from "@/components/operators/PlaceholderPicker";

const PLACEHOLDER_SOURCE =
  String.raw`\{\{\s*(?:xcom\.(?<node>[A-Za-z0-9_-]+)\.(?<key>[A-Za-z_][A-Za-z0-9_]*)|var\.(?<var>[A-Za-z_][A-Za-z0-9_]*)|input\.(?<input>[A-Za-z_][A-Za-z0-9_]*)|run\.(?<run>[A-Za-z_][A-Za-z0-9_]*)|(?<macro>yesterday_ds_nodash|tomorrow_ds_nodash|yesterday_ds|tomorrow_ds|ds_nodash|ts_nodash|ds|ts))\s*\}\}`;

const HINT_DELAY_MS = 400;
const KNOWN_PLACEHOLDER = "cm-known-placeholder";

type SyntaxHint = { readonly line: number; readonly message: string };
type DocStats = { readonly lines: number; readonly chars: number };

const placeholderMark = Decoration.mark({ class: KNOWN_PLACEHOLDER });

const placeholderHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = placeholderDecorations(view.state);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = placeholderDecorations(update.state);
    }
  },
  { decorations: (value) => value.decorations },
);

const editorHighlightStyle = HighlightStyle.define([
  { tag: tags.meta, color: "var(--cm-syntax-meta)" },
  { tag: tags.link, color: "var(--cm-syntax-atom)", textDecoration: "underline" },
  { tag: tags.heading, textDecoration: "underline", fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.keyword, color: "var(--cm-syntax-keyword)" },
  {
    tag: [tags.atom, tags.bool, tags.url, tags.contentSeparator, tags.labelName],
    color: "var(--cm-syntax-atom)",
  },
  { tag: [tags.literal, tags.inserted], color: "var(--cm-syntax-literal)" },
  { tag: tags.number, color: "var(--cm-syntax-number)" },
  { tag: [tags.string, tags.deleted], color: "var(--cm-syntax-string)" },
  {
    tag: [tags.regexp, tags.escape, tags.special(tags.string)],
    color: "var(--cm-syntax-regexp)",
  },
  { tag: tags.definition(tags.variableName), color: "var(--cm-syntax-variable-def)" },
  { tag: tags.local(tags.variableName), color: "var(--cm-syntax-local)" },
  { tag: [tags.typeName, tags.namespace], color: "var(--cm-syntax-type)" },
  { tag: tags.className, color: "var(--cm-syntax-class)" },
  { tag: [tags.special(tags.variableName), tags.macroName], color: "var(--cm-syntax-special)" },
  { tag: tags.definition(tags.propertyName), color: "var(--cm-syntax-property)" },
  { tag: tags.operator, color: "var(--cm-syntax-operator)" },
  { tag: tags.comment, color: "var(--cm-syntax-comment)" },
  { tag: tags.invalid, color: "var(--cm-syntax-invalid)" },
]);

const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13px",
    color: "var(--foreground)",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily:
      'var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    lineHeight: "1.55",
  },
  ".cm-content": {
    minHeight: "100%",
    padding: "10px 0",
    caretColor: "var(--cm-caret)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--cm-caret)",
  },
  ".cm-selectionBackground": {
    backgroundColor: "var(--cm-selection-bg)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--cm-selection-bg-focused)",
  },
  ".cm-gutters": {
    borderRight: "1px solid var(--border)",
    background: "var(--surface-2)",
    color: "var(--fg-muted)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px",
    minWidth: "34px",
  },
  ".cm-activeLine": {
    background: "color-mix(in srgb, var(--primary) 5%, transparent)",
  },
  ".cm-activeLineGutter": {
    background: "color-mix(in srgb, var(--primary) 9%, transparent)",
    color: "var(--fg-secondary)",
  },
  ".cm-focused": {
    outline: "none",
  },
  ".cm-tooltip": {
    border: "1px solid var(--cm-tooltip-border)",
    borderRadius: "8px",
    backgroundColor: "var(--cm-tooltip-bg)",
    color: "var(--cm-tooltip-fg)",
    boxShadow: "var(--cm-tooltip-shadow)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    overflow: "hidden",
    backgroundColor: "var(--cm-tooltip-bg)",
    color: "var(--cm-tooltip-fg)",
    border: "1px solid var(--cm-tooltip-border)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    backgroundColor: "var(--cm-tooltip-bg)",
    color: "var(--cm-tooltip-fg)",
    fontFamily:
      'var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    fontSize: "12px",
    padding: "4px 0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > completion-section": {
    padding: "4px 10px",
    backgroundColor: "var(--cm-tooltip-section-bg)",
    color: "var(--cm-tooltip-section-fg)",
    borderBottom: "1px solid var(--cm-tooltip-border)",
    fontSize: "10.5px",
    fontWeight: "600",
    opacity: "1",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    padding: "5px 10px",
    color: "var(--cm-tooltip-fg)",
    backgroundColor: "var(--cm-tooltip-bg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover:not([aria-selected])": {
    backgroundColor: "var(--cm-tooltip-hover-bg)",
    color: "var(--cm-tooltip-hover-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover:not([aria-selected]) .cm-completionDetail": {
    color: "var(--cm-tooltip-hover-detail)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--cm-tooltip-selected-bg)",
    color: "var(--cm-tooltip-selected-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li .cm-completionLabel": {
    color: "inherit",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li .cm-completionDetail": {
    marginLeft: "0.6em",
    color: "var(--cm-tooltip-detail)",
    fontStyle: "normal",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionLabel": {
    color: "var(--cm-tooltip-selected-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail": {
    color: "var(--cm-tooltip-selected-detail)",
  },
  ".cm-tooltip.cm-completionInfo": {
    border: "1px solid var(--cm-tooltip-border)",
    borderRadius: "8px",
    backgroundColor: "var(--cm-tooltip-bg)",
    color: "var(--cm-tooltip-fg)",
    boxShadow: "var(--cm-tooltip-shadow)",
  },
});

const DEFAULT_DIALOG_WIDTH = 860;
const DEFAULT_DIALOG_HEIGHT = 560;
const MIN_DIALOG_WIDTH = 480;
const MIN_DIALOG_HEIGHT = 320;
const DIALOG_MARGIN = 16;

type DialogFrame = {
  width: number;
  height: number;
  top: number;
  left: number;
};

type ViewportSize = { width: number; height: number };

function viewportSize(): ViewportSize {
  return { width: window.innerWidth, height: window.innerHeight };
}

function maxMargin(viewport: ViewportSize): number {
  return viewport.width < 520 || viewport.height < 380 ? 8 : DIALOG_MARGIN;
}

function clampFrame(frame: DialogFrame, viewport: ViewportSize): DialogFrame {
  const boundsW = Math.max(viewport.width, 0);
  const boundsH = Math.max(viewport.height, 0);
  const width = Math.min(Math.max(frame.width, Math.min(MIN_DIALOG_WIDTH, boundsW)), boundsW);
  const height = Math.min(Math.max(frame.height, Math.min(MIN_DIALOG_HEIGHT, boundsH)), boundsH);
  return {
    width,
    height,
    left: Math.min(Math.max(frame.left, 0), boundsW - width),
    top: Math.min(Math.max(frame.top, 0), boundsH - height),
  };
}

function defaultFrame(viewport: ViewportSize): DialogFrame {
  const margin = maxMargin(viewport);
  const availableW = Math.max(viewport.width - margin * 2, 0);
  const availableH = Math.max(viewport.height - margin * 2, 0);
  const width = Math.min(DEFAULT_DIALOG_WIDTH, availableW);
  const height = Math.min(DEFAULT_DIALOG_HEIGHT, availableH);
  return clampFrame(
    {
      width,
      height,
      top: (viewport.height - height) / 2,
      left: (viewport.width - width) / 2,
    },
    viewport,
  );
}

function maximizedFrame(viewport: ViewportSize): DialogFrame {
  const margin = maxMargin(viewport);
  return {
    top: margin,
    left: margin,
    width: Math.max(viewport.width - margin * 2, 0),
    height: Math.max(viewport.height - margin * 2, 0),
  };
}

function resizeFrame(start: DialogFrame, deltaX: number, deltaY: number, viewport: ViewportSize): DialogFrame {
  const boundsW = Math.max(viewport.width - start.left, 0);
  const boundsH = Math.max(viewport.height - start.top, 0);
  return {
    top: start.top,
    left: start.left,
    width: Math.min(Math.max(start.width + deltaX, Math.min(MIN_DIALOG_WIDTH, boundsW)), boundsW),
    height: Math.min(Math.max(start.height + deltaY, Math.min(MIN_DIALOG_HEIGHT, boundsH)), boundsH),
  };
}

function countDocStats(text: string): DocStats {
  const lines = text === "" ? 1 : text.split("\n").length;
  return { lines, chars: text.length };
}

function languageBadge(field: SourceField): "SQL" | "Python" | "Bash" {
  switch (field) {
    case "sql":
      return "SQL";
    case "code":
      return "Python";
    case "command":
      return "Bash";
  }
}

const noMatch: Completion = {
  label: "No matching placeholders",
  apply: (view) => {
    closeCompletion(view);
  },
};

export function SourceEditor({
  field,
  title,
  initialSource,
  catalog,
  readOnly,
  onSource,
  required = false,
}: {
  field: SourceField;
  /** Optional node/sheet context shown in the expanded modal header. */
  title?: string;
  initialSource: string;
  catalog: PlaceholderCatalog;
  readOnly: boolean;
  onSource: (source: string) => void;
  required?: boolean;
}) {
  const sidebarHostRef = useRef<HTMLDivElement>(null);
  const overlayHostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialSourceRef = useRef(initialSource);
  const catalogRef = useRef(catalog);
  const onSourceRef = useRef(onSource);
  const readOnlyRef = useRef(readOnly);
  const expandedRef = useRef(false);
  const [readOnlyCompartment] = useState(() => new Compartment());
  const [hint, setHint] = useState<SyntaxHint | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [frame, setFrame] = useState<DialogFrame | null>(null);
  const [stats, setStats] = useState<DocStats>(() => countDocStats(initialSource));
  const savedFrameRef = useRef<DialogFrame | null>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; frame: DialogFrame } | null>(null);
  const resizeClickRef = useRef(false);
  const clientReady = useClientReady();
  const templateCtx = useTemplateFieldContext();

  const closeDialog = useCallback(() => {
    expandedRef.current = false;
    setExpanded(false);
    setMaximized(false);
    setFrame(null);
    savedFrameRef.current = null;
    dragRef.current = null;
  }, []);
  const closeDialogRef = useRef(closeDialog);

  useLayoutEffect(() => {
    catalogRef.current = catalog;
    onSourceRef.current = onSource;
    readOnlyRef.current = readOnly;
    expandedRef.current = expanded;
    closeDialogRef.current = closeDialog;
  }, [catalog, onSource, readOnly, expanded, closeDialog]);

  useLayoutEffect(() => {
    const sidebar = sidebarHostRef.current;
    if (!sidebar) return;
    if (sidebar.closest("[inert]")) {
      throw new Error("SourceEditor host is inside an inert ancestor");
    }

    let timer: number | undefined;
    let controller: AbortController | undefined;
    let generation = 0;
    let alive = true;

    function clearPending() {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      controller?.abort();
      controller = undefined;
    }

    function schedule(text: string) {
      clearPending();
      if (text === "") {
        generation += 1;
        setHint(null);
        return;
      }
      const requestGeneration = ++generation;
      timer = window.setTimeout(() => {
        timer = undefined;
        const next = new AbortController();
        controller = next;
        void fetchPythonSyntax(text, next.signal).then(
          (found) => {
            if (!alive || requestGeneration !== generation) return;
            const current = viewRef.current;
            if (!current) return;
            if (found && (found.line < 1 || found.line > current.state.doc.lines)) {
              setHint(null);
              return;
            }
            setHint(found);
          },
          (error: unknown) => {
            if (!alive || isAbortError(error) || requestGeneration !== generation) return;
            setHint(null);
          },
        );
      }, HINT_DELAY_MS);
    }

    function placeholderSource(context: CompletionContext): CompletionResult | null {
      if (readOnlyRef.current) return null;
      const found = openPlaceholder(context.state, context.pos);
      if (!found) return null;
      const options = optionsFor(catalogRef.current, found.query);
      return {
        from: found.from,
        to: found.to,
        filter: false,
        options: options.length > 0 ? options : [noMatch],
      };
    }

    function onEscape(view: EditorView): boolean {
      // Only a rendered completion list owns Escape. A pending (still-querying)
      // completion must not swallow the key, so the modal closes right away.
      if (completionStatus(view.state) === "active") {
        return closeCompletion(view);
      }
      if (expandedRef.current) {
        closeDialogRef.current();
        return true;
      }
      return false;
    }

    const view = new EditorView({
      parent: sidebar,
      state: EditorState.create({
        doc: initialSourceRef.current,
        extensions: editorExtensions(field, readOnlyRef.current, readOnlyCompartment, placeholderSource, onEscape, (update) => {
          if (!update.docChanged) return;
          const text = update.state.doc.toString();
          setStats({ lines: update.state.doc.lines, chars: text.length });
          onSourceRef.current(text);
          if (field === "code") schedule(text);
        }),
      }),
    });
    viewRef.current = view;
    if (field === "code") schedule(initialSourceRef.current);

    return () => {
      alive = false;
      clearPending();
      view.destroy();
      viewRef.current = null;
    };
  }, [field, readOnlyCompartment]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)),
    });
  }, [readOnly, readOnlyCompartment]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    const sidebar = sidebarHostRef.current;
    const overlay = overlayHostRef.current;
    if (!view || !sidebar) return;
    const host = expanded && overlay ? overlay : sidebar;
    if (view.dom.parentElement !== host) {
      host.appendChild(view.dom);
      view.requestMeasure();
    }
    if (expanded) view.focus();
  }, [expanded, clientReady]);

  useLayoutEffect(() => {
    if (!expanded) return;
    const portal = portalRef.current;
    if (!portal) return;
    const changed: HTMLElement[] = [];
    for (const child of document.body.children) {
      if (!(child instanceof HTMLElement) || child === portal || child.hasAttribute("inert")) continue;
      child.setAttribute("inert", "");
      changed.push(child);
    }
    return () => {
      for (const child of changed) child.removeAttribute("inert");
    };
  }, [expanded, clientReady]);

  useLayoutEffect(() => {
    if (!expanded) return;
    function onResize() {
      const vp = viewportSize();
      setFrame((current) => {
        if (!current) return current;
        return maximized ? maximizedFrame(vp) : clampFrame(current, vp);
      });
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [expanded, maximized]);

  function reveal(line: number) {
    const view = viewRef.current;
    if (view) revealLine(view, line);
  }

  function insertPlaceholder(expression: string) {
    const view = viewRef.current;
    if (!view || view.state.readOnly) return;
    const selection = view.state.selection.main;
    view.dispatch({
      changes: { from: selection.from, to: selection.to, insert: expression },
      selection: { anchor: selection.from + expression.length },
      annotations: Transaction.userEvent.of("input.complete"),
      scrollIntoView: true,
    });
    view.focus();
  }

  function openDialog() {
    const next = defaultFrame(viewportSize());
    savedFrameRef.current = next;
    setMaximized(false);
    setFrame(next);
    expandedRef.current = true;
    setExpanded(true);
  }

  function toggleMaximize() {
    const vp = viewportSize();
    if (!maximized) {
      if (frame) savedFrameRef.current = frame;
      setMaximized(true);
      setFrame(maximizedFrame(vp));
    } else {
      const restore = savedFrameRef.current
        ? clampFrame(savedFrameRef.current, vp)
        : defaultFrame(vp);
      setMaximized(false);
      setFrame(restore);
    }
    viewRef.current?.requestMeasure();
  }

  function onScrimClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (resizeClickRef.current) {
      resizeClickRef.current = false;
      return;
    }
    if (event.target !== event.currentTarget) return;
    closeDialog();
  }

  function onOverlayKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || !expanded || event.defaultPrevented) return;
    const view = viewRef.current;
    if (view && event.target instanceof Node && view.dom.contains(event.target)) {
      if (completionStatus(view.state) === "active") return;
    }
    event.preventDefault();
    closeDialog();
  }

  function onResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !frame || maximized) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeClickRef.current = true;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      frame,
    };
  }

  function onResizePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const next = resizeFrame(drag.frame, event.clientX - drag.startX, event.clientY - drag.startY, viewportSize());
    savedFrameRef.current = next;
    setFrame(next);
  }

  function endResize(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // Click is dispatched after pointerup. Drop the flag on the next turn so a
    // resize that ends on the overlay does not close the dialog.
    window.setTimeout(() => {
      resizeClickRef.current = false;
    }, 0);
  }

  const label = fieldLabel(field);
  const lang = languageBadge(field);
  const dialogTitle = title?.trim() ? `${title.trim()} · ${label}` : label;
  const lineText = stats.lines === 1 ? "1 line" : `${stats.lines} lines`;
  const charText = stats.chars === 1 ? "1 char" : `${stats.chars} chars`;

  const hintButton = hint ? (
    <button
      type="button"
      onClick={() => reveal(hint.line)}
      className="source-editor-syntax-hint"
    >
      {`Line ${hint.line}: ${hint.message}`}
    </button>
  ) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div className="source-editor-inline-header">
        <div className="inspector-label-row">
          <span className="inspector-label">
            {label}
            {required ? (
              <span className="inspector-required" aria-label="required">
                {" "}
                *
              </span>
            ) : null}
          </span>
          {!readOnly ? (
            <PlaceholderPicker
              label={label}
              catalog={catalog}
              operator={templateCtx?.operator}
              readOnly={false}
              sourceCode
              onInsert={insertPlaceholder}
            />
          ) : null}
        </div>
        <button
          type="button"
          aria-label="Expand"
          onClick={openDialog}
          className="inspector-link-button"
        >
          <Maximize2 aria-hidden="true" />
          Expand
        </button>
      </div>
      <div ref={sidebarHostRef} className="source-editor-inline-host" />
      {expanded ? null : hintButton}
      {clientReady
        ? createPortal(
            <div
              ref={portalRef}
              data-source-editor-layer=""
              hidden={!expanded}
              onClick={onScrimClick}
              onKeyDown={onOverlayKeyDown}
              className={expanded ? "source-editor-scrim" : undefined}
            >
              <div
                role="dialog"
                aria-modal={expanded}
                aria-label={dialogTitle}
                data-maximized={maximized ? "true" : "false"}
                className="source-editor-dialog"
                style={
                  frame
                    ? {
                        top: frame.top,
                        left: frame.left,
                        width: frame.width,
                        height: frame.height,
                      }
                    : { display: "none" }
                }
              >
                <div className="source-editor-dialog__header">
                  <div className="source-editor-dialog__title-group">
                    <h2 className="source-editor-dialog__title" title={dialogTitle}>
                      {dialogTitle}
                    </h2>
                    <span className={`source-editor-lang-pill is-${field}`}>{lang}</span>
                    {readOnly ? (
                      <span className="source-editor-readonly-pill">Read-only</span>
                    ) : null}
                  </div>
                  <div className="source-editor-dialog__actions">
                    {!readOnly && expanded ? (
                      <PlaceholderPicker
                        label={label}
                        catalog={catalog}
                        operator={templateCtx?.operator}
                        readOnly={false}
                        sourceCode
                        onInsert={insertPlaceholder}
                        getPortalContainer={() => portalRef.current}
                      />
                    ) : null}
                    <button
                      type="button"
                      aria-label={maximized ? "Restore" : "Maximize"}
                      title={maximized ? "Restore size" : "Maximize"}
                      onClick={toggleMaximize}
                      className="source-editor-icon-btn"
                    >
                      {maximized ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
                    </button>
                    <button
                      type="button"
                      onClick={closeDialog}
                      className="source-editor-done-btn"
                    >
                      Done
                    </button>
                  </div>
                </div>
                <div ref={overlayHostRef} className="source-editor-dialog__body" />
                {expanded ? hintButton : null}
                <div className="source-editor-dialog__footer">
                  <div className="source-editor-dialog__stats">
                    <span>{lineText}</span>
                    <span aria-hidden="true">·</span>
                    <span>{charText}</span>
                  </div>
                  <div className="source-editor-dialog__footer-right">
                    <span className="source-editor-dialog__hint">
                      Type <code>{"{{"}</code> or click <code>{"{x}"}</code> for macros, inputs, variables &amp; XCom
                    </span>
                    <span className="source-editor-dialog__kbd">Esc to close</span>
                  </div>
                </div>
                {!maximized ? (
                  <div
                    aria-hidden="true"
                    data-testid="source-editor-resize-handle"
                    className="source-editor-resize-handle"
                    onPointerDown={onResizePointerDown}
                    onPointerMove={onResizePointerMove}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                  />
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function useClientReady(): boolean {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
}

function editorExtensions(
  field: SourceField,
  readOnly: boolean,
  readOnlyCompartment: Compartment,
  placeholderSource: (context: CompletionContext) => CompletionResult | null,
  onEscape: (view: EditorView) => boolean,
  onUpdate: (update: ViewUpdate) => void,
): Extension {
  // Notice: Prec.highest in editorExtensions puts our Escape handler ahead of
  // CodeMirror's completionKeymap so Escape closes an open popup first, and
  // closes the expanded modal when no popup is active.
  return [
    lineNumbers(),
    history(),
    EditorView.lineWrapping,
    syntaxHighlighting(editorHighlightStyle),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    indentUnit.of("    "),
    Prec.highest(
      keymap.of([
        { key: "Tab", run: (view) => acceptCompletion(view) || insertIndent(view) },
        { key: "Escape", run: onEscape },
      ]),
    ),
    languageFor(field),
    placeholderHighlight,
    autocompletion({
      override: [placeholderSource],
      activateOnTyping: true,
      defaultKeymap: true,
      compareCompletions: () => 0,
      // The default delay ignores Tab and Enter in the moment the list opens.
      interactionDelay: 0,
    }),
    EditorView.contentAttributes.of({
      "aria-label": fieldLabel(field),
      tabindex: "0",
    }),
    EditorView.updateListener.of(onUpdate),
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.target instanceof Element) || !event.target.closest(".cm-lineNumbers")) return false;
        const content = view.contentDOM.getBoundingClientRect();
        const pos = view.posAtCoords({ x: content.left + 1, y: event.clientY });
        if (pos == null) return false;
        revealLine(view, view.state.doc.lineAt(pos).number);
        return true;
      },
    }),
    readOnlyCompartment.of(readOnlyExtension(readOnly)),
    editorTheme,
  ];
}

function readOnlyExtension(readOnly: boolean): Extension {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

function languageFor(field: SourceField): Extension {
  switch (field) {
    case "command":
      return StreamLanguage.define(shell);
    case "code":
      return [python(), emptyDocument("print(1)")];
    case "sql":
      return sql();
    default: {
      const unexpected: never = field;
      return unexpected;
    }
  }
}

function insertIndent(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  view.dispatch(view.state.replaceSelection(view.state.facet(indentUnit)));
  return true;
}

function fieldLabel(field: SourceField): "Command" | "Code" | "SQL" {
  switch (field) {
    case "command":
      return "Command";
    case "code":
      return "Code";
    case "sql":
      return "SQL";
    default: {
      const unexpected: never = field;
      return unexpected;
    }
  }
}

function categoryLabel(kind: PlaceholderEntry["kind"]): "Date & Run" | "Input" | "Variable" | "XCom" {
  switch (kind) {
    case "macro":
      return "Date & Run";
    case "input":
      return "Input";
    case "variable":
      return "Variable";
    case "xcom":
      return "XCom";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

function insertForm(entry: PlaceholderEntry): string {
  switch (entry.kind) {
    case "macro":
      return `{{ ${entry.name} }}`;
    case "input":
      return `{{ input.${entry.name} }}`;
    case "variable":
      return `{{ var.${entry.name} }}`;
    case "xcom":
      return `{{ xcom.${entry.nodeId}.`;
    default: {
      const unexpected: never = entry;
      return unexpected;
    }
  }
}

function readHint(body: unknown): SyntaxHint | null {
  if (typeof body !== "object" || body === null || !("hint" in body)) return null;
  const hint = (body as { hint: unknown }).hint;
  if (hint === null) return null;
  if (typeof hint !== "object" || hint === null) return null;
  const line = (hint as { line?: unknown }).line;
  const message = (hint as { message?: unknown }).message;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return null;
  if (typeof message !== "string" || message === "") return null;
  return { line, message };
}

async function fetchPythonSyntax(source: string, signal: AbortSignal): Promise<SyntaxHint | null> {
  const response = await apiFetch("/python-syntax", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source }),
    signal,
  });
  if (!response.ok) return null;
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    return null;
  }
  return readHint(body);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function revealLine(view: EditorView, line: number): void {
  if (line < 1 || line > view.state.doc.lines) return;
  const found = view.state.doc.line(line);
  view.dispatch({
    selection: { anchor: found.from },
    scrollIntoView: true,
  });
  view.focus();
}

export function openPlaceholder(
  state: EditorState,
  pos: number,
): { from: number; to: number; query: string } | null {
  const before = state.sliceDoc(0, pos);
  const open = before.lastIndexOf("{{");
  if (open < 0) return null;
  const between = before.slice(open + 2);
  // Placeholders are single-line. A newline ends the scan so a stale `{{`
  // on an earlier line never keeps autocomplete pending while typing below it.
  if (between.includes("\n") || between.includes("}}")) return null;
  const afterLine = state.sliceDoc(pos).split("\n", 1)[0] ?? "";
  const closeAt = afterLine.indexOf("}}");
  const nextOpen = afterLine.indexOf("{{");
  let to = pos;
  if (closeAt >= 0 && (nextOpen < 0 || closeAt < nextOpen)) to = pos + closeAt + 2;
  return { from: open, to, query: between };
}

function optionsFor(catalog: PlaceholderCatalog, query: string): Completion[] {
  const needle = query.replace(/\s+/g, "");
  const options: Completion[] = [];
  for (const entry of catalog.entries) {
    if (entryMatches(entry, needle)) options.push(completionFor(entry));
  }
  return options;
}

function entryMatches(entry: PlaceholderEntry, needle: string): boolean {
  if (needle === "") return true;
  const body = insertForm(entry).replace(/\s+/g, "");
  const typed = body.startsWith("{{") ? body.slice(2) : body;
  if (typed.startsWith(needle)) return true;
  switch (entry.kind) {
    case "macro":
      return entry.name.startsWith(needle);
    case "input":
    case "variable":
      return entry.name.startsWith(needle);
    case "xcom":
      return (
        entry.nodeId.startsWith(needle) ||
        (entry.displayName !== null && entry.displayName.replace(/\s+/g, "").startsWith(needle))
      );
    default: {
      const unexpected: never = entry;
      return unexpected;
    }
  }
}

function completionFor(entry: PlaceholderEntry): Completion {
  const apply = applyEntry(entry);
  switch (entry.kind) {
    case "macro":
      return {
        label: entry.name,
        detail: entry.sample,
        section: categoryLabel(entry.kind),
        apply,
      };
    case "input":
      return {
        label: entry.name,
        detail: entry.inputType,
        section: categoryLabel(entry.kind),
        apply,
      };
    case "variable": {
      const parts: string[] = [];
      if (entry.scope === "task") parts.push("Task");
      else if (entry.scope === "team") parts.push(entry.teamName ? `Team: ${entry.teamName}` : "Team");
      else if (entry.scope === "global") parts.push("Global");
      if (entry.isSecret) parts.push("Secret");
      return {
        label: entry.name,
        detail: parts.length > 0 ? parts.join(" · ") : undefined,
        section: categoryLabel(entry.kind),
        apply,
      };
    }
    case "xcom":
      return {
        label: entry.nodeId,
        detail: entry.displayName ?? undefined,
        section: categoryLabel(entry.kind),
        apply,
      };
    default: {
      const unexpected: never = entry;
      return unexpected;
    }
  }
}

function applyEntry(entry: PlaceholderEntry): Completion["apply"] {
  const insert = insertForm(entry);
  return (view, completion, from, to) => {
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: [pickedCompletion.of(completion), Transaction.userEvent.of("input.complete")],
    });
  };
}

function placeholderDecorations(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const pattern = new RegExp(PLACEHOLDER_SOURCE, "g");
  for (const match of state.doc.toString().matchAll(pattern)) {
    const start = match.index;
    if (start === undefined) continue;
    const end = start + match[0].length;
    if (end > start) builder.add(start, end, placeholderMark);
  }
  return builder.finish();
}
