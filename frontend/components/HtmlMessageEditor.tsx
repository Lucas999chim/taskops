"use client";

import { Button, Input, Modal } from "@/components/ui/kit";
import {
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import { sanitizeEmailHtml } from "@/lib/sanitizeHtml";

export function HtmlMessageEditor({
  value,
  onChange,
}: {
  value: string;
  onChange: (html: string) => void;
}) {
  const [mode, setMode] = useState<"write" | "html">("write");
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(value.trim() === "");
  const editorRef = useRef<HTMLDivElement>(null);
  const emitted = useRef(value);
  const savedRange = useRef<Range | null>(null);

  useLayoutEffect(() => {
    if (mode !== "write") return;
    const node = editorRef.current;
    if (!node) return;
    if (node.dataset.synced === "true" && value === emitted.current) return;
    // A stored definition may predate server-side sanitizing; never inject it
    // into the DOM raw.
    node.innerHTML = sanitizeEmailHtml(value);
    node.dataset.synced = "true";
    emitted.current = value;
    setEmpty(isVisuallyEmpty(node));
  }, [mode, value]);

  function emit() {
    const node = editorRef.current;
    if (!node) return;
    const html = isVisuallyEmpty(node) ? "" : node.innerHTML;
    emitted.current = html;
    node.dataset.synced = "true";
    setEmpty(html === "");
    onChange(html);
  }

  function insertRich(event: ClipboardEvent<HTMLDivElement> | DragEvent<HTMLDivElement>) {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    if (!data) return;
    const html = data.getData("text/html");
    const text = data.getData("text/plain");
    event.preventDefault();
    if (html) {
      // Pasted or dropped HTML bypasses the value render path, so sanitize it here.
      document.execCommand("insertHTML", false, sanitizeEmailHtml(html));
    } else if (text) {
      document.execCommand("insertText", false, text);
    }
    emit();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Enter") return;
    const native = event.nativeEvent;
    if (native.isComposing || native.keyCode === 229) return;
    event.preventDefault();
    document.execCommand("defaultParagraphSeparator", false, "p");
    if (event.shiftKey) document.execCommand("insertLineBreak");
    else document.execCommand("insertParagraph");
    emit();
  }

  function applyCommand(command: "bold" | "italic") {
    editorRef.current?.focus();
    document.execCommand(command);
    emit();
  }

  function rememberSelection() {
    const node = editorRef.current;
    const selection = window.getSelection();
    if (!node || !selection || selection.rangeCount === 0) {
      savedRange.current = null;
      return;
    }
    const range = selection.getRangeAt(0);
    if (!node.contains(range.commonAncestorContainer)) {
      savedRange.current = null;
      return;
    }
    savedRange.current = range.cloneRange();
  }

  function openLink() {
    if (!savedRange.current || savedRange.current.collapsed) rememberSelection();
    setLinkUrl("");
    setLinkError(null);
    setLinkOpen(true);
  }

  function applyLink() {
    const allowed = allowedLink(linkUrl);
    if (allowed === null) {
      setLinkError("Enter an http, https, or mailto URL.");
      return;
    }
    const node = editorRef.current;
    const range = savedRange.current;
    if (!node || !range || range.collapsed || !node.contains(range.commonAncestorContainer)) {
      setLinkError("Select the text to link.");
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = allowed;
    anchor.appendChild(range.extractContents());
    range.insertNode(anchor);
    const after = document.createRange();
    after.setStartAfter(anchor);
    after.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(after);
    savedRange.current = null;
    setLinkOpen(false);
    setLinkError(null);
    emit();
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 8 }}>
        <Button type={mode === "write" ? "primary" : "default"} onClick={() => setMode("write")}>
          Write
        </Button>
        <Button type={mode === "html" ? "primary" : "default"} onClick={() => setMode("html")}>
          HTML
        </Button>
      </div>
      {mode === "write" ? (
        <>
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyCommand("bold")}
            >
              Bold
            </Button>
            <Button
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyCommand("italic")}
            >
              Italic
            </Button>
            <Button
              onMouseDown={(event) => {
                event.preventDefault();
                rememberSelection();
              }}
              onClick={openLink}
            >
              Link
            </Button>
          </div>
          <div style={{ position: "relative" }}>
            {empty ? (
              <span
                style={{
                  position: "absolute",
                  top: 8,
                  left: 10,
                  color: "var(--fg-muted)",
                  pointerEvents: "none",
                }}
              >
                Write the message
              </span>
            ) : null}
            <div
              ref={editorRef}
              contentEditable
              role="textbox"
              aria-multiline="true"
              onInput={emit}
              onKeyDown={onKeyDown}
              onPaste={insertRich}
              onDrop={insertRich}
              style={{
                minHeight: 120,
                padding: "8px 10px",
                border: "1px solid var(--border)",
                borderRadius: 6,
                background: "var(--surface)",
                color: "var(--foreground)",
                outline: "none",
              }}
            />
          </div>
        </>
      ) : (
        <Input.TextArea
          value={value}
          autoSize={{ minRows: 6, maxRows: 16 }}
          onChange={(event) => {
            emitted.current = event.target.value;
            onChange(event.target.value);
          }}
        />
      )}
      <Modal
        title="Link"
        open={linkOpen}
        okText="Apply"
        cancelText="Cancel"
        onCancel={() => setLinkOpen(false)}
        onOk={applyLink}
        destroyOnHidden
      >
        <Input
          autoFocus
          value={linkUrl}
          placeholder="https://example.com"
          status={linkError ? "error" : undefined}
          onChange={(event) => {
            setLinkUrl(event.target.value);
            setLinkError(null);
          }}
          onPressEnter={applyLink}
        />
        {linkError ? (
          <span style={{ display: "block", marginTop: 8, color: "var(--tone-failed-text)", fontSize: 12 }}>{linkError}</span>
        ) : null}
      </Modal>
    </div>
  );
}

function isVisuallyEmpty(node: HTMLElement): boolean {
  return (node.textContent ?? "").replace(/\u00a0/g, " ").trim() === "";
}

function allowedLink(raw: string): string | null {
  const url = raw.trim();
  if (url === "" || /^javascript:/i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return url;
    }
  } catch {
    return null;
  }
  return null;
}
