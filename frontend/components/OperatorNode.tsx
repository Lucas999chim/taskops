"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import {
  Braces,
  Clock,
  Code,
  Database,
  FileText,
  GitBranch,
  Globe,
  Mail,
  Play,
  Radar,
  Server,
  Terminal,
  Upload,
} from "lucide-react";
import { useCanvasRun } from "@/components/CanvasRunWatch";
import { canvasToneLabel } from "@/lib/attemptStatus";
import { operatorLabel } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { formatShortDuration, operatorAccent } from "@/lib/operatorVisuals";

const OPERATOR_ICONS: Record<string, ReactNode> = {
  start: <Play aria-hidden="true" />,
  bash: <Terminal aria-hidden="true" />,
  python: <Code aria-hidden="true" />,
  ssh: <Server aria-hidden="true" />,
  sql_execute: <Database aria-hidden="true" />,
  sql_export: <FileText aria-hidden="true" />,
  timedelta: <Clock aria-hidden="true" />,
  branch: <GitBranch aria-hidden="true" />,
  http: <Globe aria-hidden="true" />,
  sftp: <Upload aria-hidden="true" />,
  sftp_sensor: <Radar aria-hidden="true" />,
  send_email: <Mail aria-hidden="true" />,
};

export function OperatorNode({ id, data, selected }: NodeProps<OperatorFlowNode>) {
  const watched = useCanvasRun();
  const tone = watched?.marks.get(id);
  const attempt = watched?.run?.attempts.find((row) => row.node_id === id) ?? null;
  const running = tone === "running" || tone === "checking";
  const now = useNow(running);
  const duration = nodeDuration(attempt, running ? now : null);
  const typeLabel = operatorLabel(data.operator);
  const customName = data.displayName?.trim() ?? "";
  const title = customName || typeLabel;
  const statusLabel = tone ? canvasToneLabel(tone) : null;
  const accent = operatorAccent(data.operator);
  const className = [
    "operator-node",
    data.operator === "start" ? "is-start" : "",
    data.operator === "branch" ? "is-branch" : "",
    selected ? "is-selected" : "",
    tone ? "is-run" : "",
    tone ? `is-run-${tone}` : "",
    running ? "is-breathing" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const handleStyle = {
    width: 9,
    height: 9,
    border: "2px solid var(--surface)",
    background: "var(--fg-muted)",
  };

  return (
    <div
      className={className}
      style={{ ["--operator-accent" as string]: accent }}
      data-testid={`operator-node-${id}`}
    >
      <span className="operator-node__accent" aria-hidden="true" />
      <Handle type="target" position={Position.Left} style={handleStyle} />
      <div className="operator-node__body">
        <div className="operator-node__top">
          <span className="operator-node__icon" aria-hidden="true">
            {OPERATOR_ICONS[data.operator] ?? <Braces aria-hidden="true" />}
          </span>
          <div className="operator-node__titles">
            <div className="operator-node__label" title={title}>
              {title}
            </div>
            <div className="operator-node__type">{customName ? typeLabel : "Operator"}</div>
          </div>
          {tone ? <span className={`operator-node__dot is-run-${tone}`} aria-hidden="true" /> : null}
        </div>
        {statusLabel && tone ? (
          <button
            type="button"
            className={`operator-node__status nodrag nopan is-run-${tone}`}
            aria-label={`${statusLabel}. Read log for ${id}`}
            onClick={(event) => {
              event.stopPropagation();
              watched?.openNode(id);
            }}
          >
            <span>{statusLabel}</span>
            {duration ? <span className="operator-node__duration">{duration}</span> : null}
          </button>
        ) : null}
      </div>
      {data.operator === "branch" ? (
        <>
          <span className="operator-node__port is-true" style={{ top: "36%" }}>
            true
          </span>
          <span className="operator-node__port is-false" style={{ top: "72%" }}>
            false
          </span>
          <Handle
            id="true"
            type="source"
            position={Position.Right}
            className="operator-handle is-true"
            style={{ ...handleStyle, top: "36%", background: "var(--tone-success-dot)" }}
          />
          <Handle
            id="false"
            type="source"
            position={Position.Right}
            className="operator-handle is-false"
            style={{ ...handleStyle, top: "72%", background: "var(--tone-failed-dot)" }}
          />
        </>
      ) : (
        <Handle type="source" position={Position.Right} style={handleStyle} />
      )}
    </div>
  );
}

/** A one-second clock only while a node is live, so finished nodes stay still. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

function nodeDuration(
  attempt: { started_at?: string | null; finished_at?: string | null } | null,
  now: number | null,
): string | null {
  const startedAt = attempt?.started_at ? new Date(attempt.started_at).getTime() : null;
  if (startedAt === null || !Number.isFinite(startedAt)) return null;
  const end = attempt?.finished_at ? new Date(attempt.finished_at).getTime() : now;
  if (end === null || !Number.isFinite(end)) return null;
  const elapsed = end - startedAt;
  if (elapsed < 0) return null;
  return formatShortDuration(elapsed);
}
