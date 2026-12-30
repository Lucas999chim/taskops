"use client";

import { useEffect, useMemo, useState } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { AlertTriangle, SkipForward } from "lucide-react";
import { OperatorGlyph } from "@/components/OperatorGlyph";
import {
  useOperatorEntry,
  useOperatorMissing,
} from "@/components/OperatorCatalogProvider";
import { useCanvasRun } from "@/components/CanvasRunWatch";
import { canvasToneLabel } from "@/lib/attemptStatus";
import { operatorLabel } from "@/lib/dagDefinition";
import { isLabeledBranchNode, type OperatorFlowNode } from "@/lib/dagFlow";
import { triggerRuleBadge, triggerRuleDescription, triggerRuleOf } from "@/lib/triggerRule";
import { formatShortDuration, operatorAccent } from "@/lib/operatorVisuals";
import { nodeSummary } from "@/lib/nodeSummary";
import { useNodeValidation } from "@/components/operators/NodeValidationContext";

const EMPTY_ISSUES: never[] = [];

export function OperatorNode({ id, data, selected }: NodeProps<OperatorFlowNode>) {
  const watched = useCanvasRun();
  const tone = watched?.marks.get(id);
  const attempt = watched?.run?.attempts.find((row) => row.node_id === id) ?? null;
  const running = tone === "running" || tone === "checking";
  const now = useNow(running);
  const duration = nodeDuration(attempt, running ? now : null);
  const typeLabel = operatorLabel(data.operator);
  const customName = data.displayName?.trim() ?? "";
  const entry = useOperatorEntry(data.operator);
  const missing = useOperatorMissing(data.operator);
  const { issues, validationTriggered, connections, showIssues } = useNodeValidation(id);
  const activeIssues = showIssues && !missing ? issues : EMPTY_ISSUES;
  const summary = useMemo(
    () =>
      missing
        ? ""
        : nodeSummary({ operator: data.operator, config: data.config }, connections, entry),
    [connections, data.config, data.operator, entry, missing],
  );
  const title = customName || typeLabel;
  const typeLine = missing
    ? `Missing plugin · ${data.operator}`
    : customName
      ? summary
        ? `${typeLabel} · ${summary}`
        : typeLabel
      : summary || typeLabel;
  const issueTitle = activeIssues.map((issue) => issue.message).join("\n");
  // A manifest `kind: "branch"` plugin selects downstream nodes exactly like
  // `python_branch`; give it the same icon and accent so the canvas reads it
  // as a branch, while the built-in comparison `branch` keeps its own ports.
  const branchPlugin =
    data.operator !== "branch" &&
    data.operator !== "sql_branch" &&
    (data.operator === "python_branch" || entry?.kind === "branch");
  // The comparison branch and a boolean-mode SQL branch both use the two
  // labeled true/false source ports. node_id mode uses one plain port.
  const labeledBranch = isLabeledBranchNode({ data });
  const statusLabel = tone ? canvasToneLabel(tone) : null;
  const accent = operatorAccent(data.operator, entry?.kind);
  const className = [
    "operator-node",
    data.operator === "start" ? "is-start" : "",
    labeledBranch ? "is-branch" : "",
    branchPlugin ? "is-branch-plugin" : "",
    missing ? "is-missing" : "",
    selected ? "is-selected" : "",
    tone ? "is-run" : "",
    tone ? `is-run-${tone}` : "",
    running ? "is-breathing" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const badge = triggerRuleBadge(data.triggerRule);
  const rule = triggerRuleOf(data.triggerRule);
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
      data-missing={missing ? "true" : undefined}
      data-invalid={activeIssues.length > 0 ? "true" : undefined}
    >
      <span className="operator-node__accent" aria-hidden="true" />
      <Handle type="target" position={Position.Left} style={handleStyle} />
      <div className="operator-node__body">
        <div className="operator-node__top">
          <span className="operator-node__icon" aria-hidden="true">
            <OperatorGlyph
              operator={data.operator}
              icon={
                entry?.icon ||
                (branchPlugin && entry && !entry.builtin ? "GitFork" : "")
              }
            />
          </span>
          <div className="operator-node__titles">
            <div className="operator-node__label" title={title}>
              {title}
            </div>
            <div className="operator-node__type" title={typeLine}>
              {typeLine}
            </div>
          </div>
          {activeIssues.length > 0 ? (
            <span
              className={`operator-node__validation-badge${validationTriggered ? " is-error" : " is-incomplete"}`}
              data-invalid="true"
              data-testid={`node-validation-badge-${id}`}
              title={issueTitle}
              aria-label={`${activeIssues.length} validation ${activeIssues.length === 1 ? "issue" : "issues"}: ${activeIssues[0].message}`}
            >
              <AlertTriangle aria-hidden="true" />
              {validationTriggered ? <span>{activeIssues.length}</span> : null}
            </span>
          ) : null}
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
            {tone === "skipped" ? (
              <SkipForward
                data-skip-icon
                aria-hidden="true"
                className="operator-node__status-icon"
              />
            ) : null}
            <span>{statusLabel}</span>
            {duration ? <span className="operator-node__duration">{duration}</span> : null}
          </button>
        ) : null}
        {badge ? (
          <span
            className="operator-node__trigger-badge"
            title={`Trigger rule: ${triggerRuleDescription(rule)}`}
            data-testid={`trigger-rule-badge-${id}`}
          >
            {badge}
          </span>
        ) : null}
      </div>
      {labeledBranch ? (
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
