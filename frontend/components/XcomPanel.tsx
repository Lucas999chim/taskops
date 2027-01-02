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
  nodeId: string | null;
  attemptNumber: number | null;
  xcom: XcomView;
};

type Notice = "invalid" | "run-empty" | "node-empty" | "values" | "none";

export function XcomPanel({
  runId,
  attemptId,
  attemptStatus,
  open,
  canView = true,
  selectedNodeId,
  nodeLabels,
  hideNodeIdentity = false,
}: {
  runId: string | number;
  attemptId: number | null;
  attemptStatus: string | null;
  open: boolean;
  canView?: boolean;
  selectedNodeId?: string | null;
  nodeLabels?: Record<string, string>;
  hideNodeIdentity?: boolean;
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
  }, [open, canView, runId, attemptId, attemptStatus, selectedNodeId]);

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

  const allRunMode = selectedNodeId === null;
  const selected = attempts?.find((row) => row.attemptId === attemptId) ?? null;
  const groups = allRunMode && attempts !== null ? latestNodeGroups(attempts) : [];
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
      {attempts === null ? null : allRunMode ? (
        groups.length === 0 ? (
          <Typography.Paragraph
            type="secondary"
            style={{ margin: "8px 0 0" }}
            data-testid="xcom-run-empty"
          >
            This run has no XCom yet.
          </Typography.Paragraph>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 8 }}>
            {groups.map((group) => {
              const groupKey = group.nodeId ?? `attempt-${group.attemptId}`;
              const label =
                hideNodeIdentity || group.nodeId === null
                  ? group.attemptNumber !== null
                    ? `Attempt ${group.attemptNumber}`
                    : "Output"
                  : nodeLabels?.[group.nodeId] ?? group.nodeId;
              return (
                <div
                  key={groupKey}
                  data-testid={
                    hideNodeIdentity || group.nodeId === null
                      ? "xcom-group-redacted"
                      : `xcom-group-${group.nodeId}`
                  }
                  style={{
                    border: `1px solid ${token.colorBorderSecondary}`,
                    borderRadius: 8,
                    padding: 10,
                    background: "var(--surface)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                    <Typography.Text strong>{label}</Typography.Text>
                    {!hideNodeIdentity && group.nodeId !== null && group.attemptNumber !== null ? (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {`Attempt ${group.attemptNumber}`}
                      </Typography.Text>
                    ) : null}
                  </div>
                  {group.xcom.status === "invalid" ? (
                    <Typography.Paragraph type="danger" style={{ margin: "8px 0 0" }}>
                      {group.xcom.reason}
                    </Typography.Paragraph>
                  ) : (
                    <XcomValues
                      values={group.xcom.values}
                      keyPrefix={`${groupKey}:`}
                      expanded={expanded}
                      token={token}
                      copied={copied}
                      onToggle={(key) =>
                        setExpanded((current) => ({ ...current, [key]: !current[key] }))
                      }
                      onCopy={(text, key) => void copyText(text, key)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : notice === null ? null : (
        noticeBody(notice, selected, {
          expanded,
          token,
          copied,
          onToggle: (key) => setExpanded((current) => ({ ...current, [key]: !current[key] })),
          onCopy: (text, key) => void copyText(text, key),
        })
      )}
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
  keyPrefix = "",
  expanded,
  token,
  copied,
  onToggle,
  onCopy,
}: {
  values: Record<string, unknown>;
  keyPrefix?: string;
  expanded: Record<string, boolean>;
  token: ReturnType<typeof theme.useToken>["token"];
  copied: string | null;
  onToggle: (key: string) => void;
  onCopy: (text: string, key: string) => void;
}) {
  const keys = Object.keys(values);
  const allCopyKey = `${keyPrefix}all`;
  return (
    <div style={{ marginTop: 8 }}>
      <Button
        size="small"
        type="link"
        style={{ paddingInline: 0 }}
        onClick={() => onCopy(JSON.stringify(values), allCopyKey)}
      >
        {copied === allCopyKey ? <Check aria-hidden="true" /> : null}
        {copied === allCopyKey ? "Copied" : "Copy all"}
      </Button>
      {keys.map((key) => {
        const full = JSON.stringify(values[key], null, 2) ?? "null";
        const preview = previewOf(full);
        const stateKey = `${keyPrefix}${key}`;
        const open = expanded[stateKey] === true;
        const shown = open ? full : preview.text;
        const copyKey = `${keyPrefix}value:${key}`;
        return (
          <div key={key} style={{ marginTop: 8 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
              <Typography.Text code>{key}</Typography.Text>
              <Button
                size="small"
                type="link"
                style={{ paddingInline: 0 }}
                onClick={() => onCopy(key, `${keyPrefix}key:${key}`)}
              >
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
                <Button
                  size="small"
                  type="link"
                  style={{ paddingInline: 0 }}
                  onClick={() => onToggle(stateKey)}
                >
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

function latestNodeGroups(attempts: XcomAttempt[]): XcomAttempt[] {
  const byNode = new Map<string, XcomAttempt>();
  for (const row of attempts) {
    const key = row.nodeId ?? `attempt-${row.attemptId}`;
    const hasPayload =
      row.xcom.status === "invalid" || Object.keys(row.xcom.values).length > 0;
    if (!hasPayload) continue;
    const prev = byNode.get(key);
    if (!prev || row.attemptId > prev.attemptId) {
      byNode.set(key, row);
    }
  }
  return Array.from(byNode.values()).sort((a, b) => a.attemptId - b.attemptId);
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
  const nodeId = typeof row.node_id === "string" && row.node_id !== "" ? row.node_id : null;
  const attemptNumber = typeof row.attempt_number === "number" ? row.attempt_number : null;
  return { attemptId: row.attempt_id, nodeId, attemptNumber, xcom };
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
