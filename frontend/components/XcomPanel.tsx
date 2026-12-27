"use client";

import { apiFetch } from "@/lib/api";
import { App, Button, Typography, theme } from "@/components/ui/kit";
import { Check } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

const PREVIEW_CHARS = 2048;
const PREVIEW_LINES = 40;

type XcomOk = { status: "ok"; values: Record<string, unknown> };
type XcomInvalid = { status: "invalid"; reason: string };
type XcomView = XcomOk | XcomInvalid;

type XcomAttempt = {
  attemptId: number;
  xcom: XcomView;
};

type Notice = "invalid" | "run-empty" | "node-empty" | "values" | "none";

export function XcomPanel({
  runId,
  attemptId,
  attemptStatus,
  open,
  canView = true,
}: {
  runId: string | number;
  attemptId: number | null;
  attemptStatus: string | null;
  open: boolean;
  canView?: boolean;
}) {
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const [attempts, setAttempts] = useState<XcomAttempt[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !canView) return;
    let stopped = false;
    const controller = new AbortController();

    async function load() {
      setLoading(true);
      try {
        const response = await apiFetch(`/runs/${runId}/xcom`, { signal: controller.signal });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setAttempts(null);
          setError(explainFailure(body, response.status));
          return;
        }
        const parsed = readXcomResponse(body);
        if (!parsed) {
          setAttempts(null);
          setError("XCom response has an unexpected format");
          return;
        }
        setError(null);
        setAttempts(parsed);
      } catch (cause: unknown) {
        if (stopped || (cause instanceof DOMException && cause.name === "AbortError")) return;
        setAttempts(null);
        setError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (!stopped) setLoading(false);
      }
    }

    void load();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [open, canView, runId, attemptId, attemptStatus]);

  if (!open) return null;

  if (!canView) {
    return (
      <section style={{ marginBottom: 16 }}>
        <Typography.Text strong>XCom</Typography.Text>
        <Typography.Paragraph type="secondary" style={{ margin: "8px 0 0" }}>
          You do not have permission to view XCom outputs for this task.
        </Typography.Paragraph>
      </section>
    );
  }

  const selected = attempts?.find((row) => row.attemptId === attemptId) ?? null;
  const notice = attempts === null ? null : noticeFor(selected?.xcom ?? null, attempts);

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1600);
    } catch {
      message.error("Copy failed");
    }
  }

  return (
    <section style={{ marginBottom: 16 }}>
      <Typography.Text strong>XCom</Typography.Text>
      {error ? (
        <Typography.Paragraph type="danger" style={{ margin: "8px 0 0" }}>
          {error}
        </Typography.Paragraph>
      ) : null}
      {loading && attempts === null ? (
        <Typography.Paragraph type="secondary" style={{ margin: "8px 0 0" }}>
          Reading XCom
        </Typography.Paragraph>
      ) : null}
      {notice === null
        ? null
        : noticeBody(notice, selected, {
            expanded,
            token,
            copied,
            onToggle: (key) => setExpanded((current) => ({ ...current, [key]: !current[key] })),
            onCopy: (text, key) => void copyText(text, key),
          })}
    </section>
  );
}

function noticeBody(
  notice: Notice,
  selected: XcomAttempt | null,
  actions: {
    expanded: Record<string, boolean>;
    token: ReturnType<typeof theme.useToken>["token"];
    copied: string | null;
    onToggle: (key: string) => void;
    onCopy: (text: string, key: string) => void;
  },
): ReactNode {
  switch (notice) {
    case "invalid":
      return selected?.xcom.status === "invalid" ? (
        <Typography.Paragraph style={{ margin: "8px 0 0" }}>{selected.xcom.reason}</Typography.Paragraph>
      ) : null;
    case "run-empty":
      return (
        <Typography.Paragraph type="secondary" style={{ margin: "8px 0 0" }}>
          This run has no XCom yet.
        </Typography.Paragraph>
      );
    case "node-empty":
      return (
        <Typography.Paragraph type="secondary" style={{ margin: "8px 0 0" }}>
          This node has no XCom.
        </Typography.Paragraph>
      );
    case "values":
      return selected?.xcom.status === "ok" ? (
        <XcomValues
          values={selected.xcom.values}
          expanded={actions.expanded}
          token={actions.token}
          copied={actions.copied}
          onToggle={actions.onToggle}
          onCopy={actions.onCopy}
        />
      ) : null;
    case "none":
      return null;
    default: {
      const unexpected: never = notice;
      return unexpected;
    }
  }
}

function XcomValues({
  values,
  expanded,
  token,
  copied,
  onToggle,
  onCopy,
}: {
  values: Record<string, unknown>;
  expanded: Record<string, boolean>;
  token: ReturnType<typeof theme.useToken>["token"];
  copied: string | null;
  onToggle: (key: string) => void;
  onCopy: (text: string, key: string) => void;
}) {
  const keys = Object.keys(values);
  return (
    <div style={{ marginTop: 8 }}>
      <Button
        size="small"
        type="link"
        style={{ paddingInline: 0 }}
        onClick={() => onCopy(JSON.stringify(values), "all")}
      >
        {copied === "all" ? <Check aria-hidden="true" /> : null}
        {copied === "all" ? "Copied" : "Copy all"}
      </Button>
      {keys.map((key) => {
        const full = JSON.stringify(values[key], null, 2) ?? "null";
        const preview = previewOf(full);
        const open = expanded[key] === true;
        const shown = open ? full : preview.text;
        const copyKey = `value:${key}`;
        return (
          <div key={key} style={{ marginTop: 8 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
              <Typography.Text code>{key}</Typography.Text>
              <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => onCopy(key, `key:${key}`)}>
                Copy key
              </Button>
              <Button
                size="small"
                type="link"
                style={{ paddingInline: 0 }}
                onClick={() => onCopy(JSON.stringify(values[key]) ?? "null", copyKey)}
              >
                {copied === copyKey ? <Check aria-hidden="true" /> : null}
                {copied === copyKey ? "Copied" : "Copy value"}
              </Button>
              {preview.truncated ? (
                <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => onToggle(key)}>
                  {open ? "Collapse" : "Expand"}
                </Button>
              ) : null}
            </div>
            <pre
              style={{
                margin: "4px 0 0",
                padding: 8,
                borderRadius: 8,
                background: token.colorBorderSecondary,
                color: token.colorText,
                fontFamily: token.fontFamilyCode,
                fontSize: 12,
                lineHeight: "20px",
                whiteSpace: "pre-wrap",
                overflow: "auto",
              }}
            >
              {shown}
            </pre>
          </div>
        );
      })}
    </div>
  );
}

function noticeFor(selected: XcomView | null, attempts: XcomAttempt[]): Notice {
  if (selected?.status === "invalid") return "invalid";
  const runEmpty = attempts.every(
    (row) => row.xcom.status === "ok" && Object.keys(row.xcom.values).length === 0,
  );
  if (runEmpty) return "run-empty";
  if (selected === null || (selected.status === "ok" && Object.keys(selected.values).length === 0)) {
    return "node-empty";
  }
  if (selected.status === "ok") return "values";
  return "none";
}

function previewOf(full: string): { text: string; truncated: boolean } {
  const lines = full.split("\n");
  let text = lines.length > PREVIEW_LINES ? lines.slice(0, PREVIEW_LINES).join("\n") : full;
  let truncated = lines.length > PREVIEW_LINES;
  if (text.length > PREVIEW_CHARS) {
    text = text.slice(0, PREVIEW_CHARS);
    truncated = true;
  }
  if (!truncated && text !== full) truncated = true;
  return { text, truncated };
}

function readXcomResponse(body: unknown): XcomAttempt[] | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.attempts)) return null;
  const attempts: XcomAttempt[] = [];
  for (const item of record.attempts) {
    const row = readAttempt(item);
    if (!row) return null;
    attempts.push(row);
  }
  return attempts;
}

function readAttempt(item: unknown): XcomAttempt | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (typeof row.attempt_id !== "number") return null;
  const xcom = readXcom(row.xcom);
  if (!xcom) return null;
  return { attemptId: row.attempt_id, xcom };
}

function readXcom(value: unknown): XcomView | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.status === "ok") {
    if (!row.values || typeof row.values !== "object" || Array.isArray(row.values)) return null;
    return { status: "ok", values: row.values as Record<string, unknown> };
  }
  if (row.status === "invalid") {
    if (typeof row.reason !== "string") return null;
    return { status: "invalid", reason: row.reason };
  }
  return null;
}

function explainFailure(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
