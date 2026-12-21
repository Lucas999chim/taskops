"use client";

import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { defaultHighlightStyle, indentUnit, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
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
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { apiFetch } from "@/lib/api";
import type { PlaceholderCatalog, PlaceholderEntry, SourceField } from "@/lib/placeholderCatalog";

const PLACEHOLDER_SOURCE =
  String.raw`\{\{\s*(?:xcom\.(?<node>[A-Za-z0-9_-]+)\.(?<key>[A-Za-z_][A-Za-z0-9_]*)|var\.(?<var>[A-Za-z_][A-Za-z0-9_]*)|input\.(?<input>[A-Za-z_][A-Za-z0-9_]*)|run\.(?<run>[A-Za-z_][A-Za-z0-9_]*)|(?<macro>yesterday_ds_nodash|tomorrow_ds_nodash|yesterday_ds|tomorrow_ds|ds_nodash|ts_nodash|ds|ts))\s*\}\}`;

const HINT_DELAY_MS = 400;
const KNOWN_PLACEHOLDER = "cm-known-placeholder";

type SyntaxHint = { readonly line: number; readonly message: string };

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

const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13px",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  },
  ".cm-content": {
    minHeight: "100%",
  },
  [`.${KNOWN_PLACEHOLDER}`]: {
    backgroundColor: "#FDE68A",
    borderRadius: "2px",
  },
});

const sidebarHostStyle = {
  height: 200,
  overflow: "hidden",
  border: "1px solid var(--border)",
  borderRadius: 6,
  background: "var(--surface)",
} as const;

const overlayHostStyle = { flex: 1, minHeight: 0, overflow: "hidden" } as const;

const DEFAULT_DIALOG_WIDTH = 720;
const DEFAULT_DIALOG_HEIGHT = 480;
const MIN_DIALOG_WIDTH = 480;
const MIN_DIALOG_HEIGHT = 320;

type DialogFrame = {
  width: number;
  height: number;
  top: number;
  left: number;
};

type ViewportSize = { width: number; height: number };

const scrimStyle = {
  position: "fixed",
  inset: 0,
  zIndex: 2000,
  background: "rgba(17, 24, 39, 0.45)",
} as const;

const resizeHandleStyle = {
  position: "absolute",
  right: 0,
  bottom: 0,
  zIndex: 1,
  width: 18,
  height: 18,
  cursor: "nwse-resize",
  touchAction: "none",
  background:
    "linear-gradient(135deg, transparent 0 42%, var(--fg-secondary) 42% 54%, transparent 54% 64%, var(--fg-secondary) 64% 76%, transparent 76%)",
} as const;

function viewportSize(): ViewportSize {
  return { width: window.innerWidth, height: window.innerHeight };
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
  const width = Math.min(DEFAULT_DIALOG_WIDTH, Math.max(viewport.width, 0));
  const height = Math.min(DEFAULT_DIALOG_HEIGHT, Math.max(viewport.height, 0));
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

function dialogStyle(frame: DialogFrame) {
  return {
    position: "absolute" as const,
    top: frame.top,
    left: frame.left,
    width: frame.width,
    height: frame.height,
    boxSizing: "border-box" as const,
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: 6,
    padding: 16,
    display: "flex" as const,
    flexDirection: "column" as const,
    gap: 12,
  };
}

const controlButtonStyle = {
  border: "1px solid var(--border)",
  background: "var(--surface)",
  borderRadius: 6,
  padding: "2px 8px",
  fontSize: 12,
  lineHeight: "20px",
  color: "var(--foreground)",
  cursor: "pointer",
} as const;

const noMatch: Completion = {
  label: "No matching placeholders",
  apply: (view) => {
    closeCompletion(view);
  },
};

export function SourceEditor({
  field,
  initialSource,
  catalog,
  readOnly,
  onSource,
  required = false,
}: {
  field: SourceField;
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
  const [readOnlyCompartment] = useState(() => new Compartment());
  const [hint, setHint] = useState<SyntaxHint | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [frame, setFrame] = useState<DialogFrame | null>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; frame: DialogFrame } | null>(null);
  const resizeClickRef = useRef(false);
  const clientReady = useClientReady();

  useLayoutEffect(() => {
    catalogRef.current = catalog;
    onSourceRef.current = onSource;
    readOnlyRef.current = readOnly;
  }, [catalog, onSource, readOnly]);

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
      return closeCompletion(view);
    }

    const view = new EditorView({
      parent: sidebar,
      state: EditorState.create({
        doc: initialSourceRef.current,
        extensions: editorExtensions(field, readOnlyRef.current, readOnlyCompartment, placeholderSource, onEscape, (update) => {
          if (!update.docChanged) return;
          const text = update.state.doc.toString();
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
      setFrame((current) => (current ? clampFrame(current, viewportSize()) : current));
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [expanded]);

  function reveal(line: number) {
    const view = viewRef.current;
    if (view) revealLine(view, line);
  }

  function openDialog() {
    setFrame(defaultFrame(viewportSize()));
    setExpanded(true);
  }

  function closeDialog() {
    setExpanded(false);
    setFrame(null);
    dragRef.current = null;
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
    if (event.key !== "Escape" || !expanded) return;
    const view = viewRef.current;
    if (view && event.target instanceof Node && view.dom.contains(event.target)) return;
    event.preventDefault();
    closeDialog();
  }

  function onResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !frame) return;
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
    setFrame(resizeFrame(drag.frame, event.clientX - drag.startX, event.clientY - drag.startY, viewportSize()));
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

  const hintButton = hint ? (
    <button
      type="button"
      onClick={() => reveal(hint.line)}
      style={{
        textAlign: "left",
        background: "var(--tone-failed-bg)",
        color: "#991B1B",
        border: "1px solid #FECACA",
        borderRadius: 6,
        padding: "4px 8px",
        fontSize: 12,
        lineHeight: "18px",
        cursor: "pointer",
      }}
    >
      {`Line ${hint.line}: ${hint.message}`}
    </button>
  ) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>
          {fieldLabel(field)}
          {required ? (
            <span className="inspector-required" aria-label="required">
              {" "}
              *
            </span>
          ) : null}
        </span>
        <button type="button" aria-label="Expand" onClick={openDialog} style={controlButtonStyle}>
          Expand
        </button>
      </div>
      <div
        ref={sidebarHostRef}
        style={sidebarHostStyle}
      />
      {expanded ? null : hintButton}
      {clientReady
        ? createPortal(
            <div
              ref={portalRef}
              data-source-editor-layer=""
              hidden={!expanded}
              onClick={onScrimClick}
              onKeyDown={onOverlayKeyDown}
              style={expanded ? scrimStyle : undefined}
            >
              <div
                role="dialog"
                aria-modal={expanded}
                aria-label={fieldLabel(field)}
                style={frame ? dialogStyle(frame) : { display: "none" }}
              >
                <div>
                  <button type="button" aria-label="Close" onClick={closeDialog} style={controlButtonStyle}>
                    Close
                  </button>
                </div>
                <div ref={overlayHostRef} style={overlayHostStyle} />
                {expanded ? hintButton : null}
                <div
                  aria-hidden="true"
                  style={resizeHandleStyle}
                  onPointerDown={onResizePointerDown}
                  onPointerMove={onResizePointerMove}
                  onPointerUp={endResize}
                  onPointerCancel={endResize}
                />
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
  return [
    lineNumbers(),
    history(),
    EditorView.lineWrapping,
    syntaxHighlighting(defaultHighlightStyle),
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

function categoryLabel(kind: PlaceholderEntry["kind"]): "Input" | "Variable" | "XCom" {
  switch (kind) {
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

function openPlaceholder(
  state: EditorState,
  pos: number,
): { from: number; to: number; query: string } | null {
  const before = state.sliceDoc(0, pos);
  const open = before.lastIndexOf("{{");
  if (open < 0) return null;
  const between = before.slice(open + 2);
  if (between.includes("}}")) return null;
  const after = state.sliceDoc(pos);
  const closeAt = after.indexOf("}}");
  const nextOpen = after.indexOf("{{");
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
    case "input":
    case "variable":
      return { label: entry.name, section: categoryLabel(entry.kind), apply };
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
