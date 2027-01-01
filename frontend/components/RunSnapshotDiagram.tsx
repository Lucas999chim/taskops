"use client";

import Link from "next/link";
import { SkipForward } from "lucide-react";
import {
  attemptForNode,
  attemptIdForNode,
  connectionWaitTag,
  failureCauseLabel,
  retryLabel,
  snapshotNodeLabel,
  triggerChildRunId,
  type AttemptRef,
} from "@/lib/attemptStatus";
import { autoLayoutVertical } from "@/lib/autoLayout";
import { parseDefinition, type OperatorConfig } from "@/lib/dagDefinition";
import { formatInMacau } from "@/lib/runDisplay";
import { edgeId, isLabeledBranchNode, labeledEdgeProps } from "@/lib/dagFlow";
import { formatShortDuration, operatorAccent } from "@/lib/operatorVisuals";
import { triggerRuleBadge, triggerRuleDescription, triggerRuleOf } from "@/lib/triggerRule";
import { OperatorGlyph } from "@/components/OperatorGlyph";
import {
  useOperatorEntry,
  useOperatorMissing,
} from "@/components/OperatorCatalogProvider";
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Button, Popover, Spin, Tag } from "@/components/ui/kit";
import { ManualBadge } from "@/components/StatusTag";
import { singleNodeManualMarks } from "@/lib/markSuccessDisplay";
import { createContext, useContext, useMemo } from "react";

type SnapshotNodeData = {
  label: string;
  operator: string;
  config: OperatorConfig;
  operatorName: string;
  description: string | null;
  status: string | null;
  selected: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  attemptNumber: number | null;
  retryIndex: number;
  control: boolean;
  ready: boolean;
  triggerRule: string | undefined;
  failureCause: string | null;
  waitTag: string | null;
  waitMessage: string | null;
  childRunId: number | null;
  markedSuccessBy: string | null;
  markedSuccessAt: string | null;
  orientation: SnapshotOrientation;
};

export type SnapshotOrientation = "horizontal" | "vertical";

type SnapshotNode = Node<SnapshotNodeData, "snapshot">;

const nodeTypes = { snapshot: SnapshotNodeView };
const SNAPSHOT_MIN_ZOOM = 0.35;

const SnapshotAttemptsContext = createContext<(nodeId: string) => void>(() => undefined);

export { attemptIdForNode };

export function RunSnapshotDiagram({
  definition,
  attempts,
  selectedNodeId,
  onSelectNode,
  onOpenAttempts,
  className,
  fitToken = 0,
  orientation = "horizontal",
}: {
  definition: unknown;
  attempts: AttemptRef[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  onOpenAttempts: (nodeId: string) => void;
  className?: string;
  fitToken?: number;
  orientation?: SnapshotOrientation;
}) {
  const flow = useMemo(
    () => snapshotFlow(definition, attempts, selectedNodeId, orientation),
    [definition, attempts, selectedNodeId, orientation],
  );

  if (flow.nodes.length === 0) {
    return null;
  }

  return (
    <ReactFlowProvider>
      <SnapshotAttemptsContext.Provider value={onOpenAttempts}>
        <div
          className={`run-snapshot${className ? ` ${className}` : ""}`}
          data-orientation={orientation}
        >
          <ReactFlow
            key={`${orientation}-${fitToken}`}
            nodes={flow.nodes}
            edges={flow.edges}
            nodeTypes={nodeTypes}
            nodesDraggable={false}
            nodesConnectable={false}
            edgesReconnectable={false}
            elementsSelectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            onNodeClick={(_event, node) => onSelectNode(node.id)}
            minZoom={SNAPSHOT_MIN_ZOOM}
            fitView
            fitViewOptions={{ padding: 0.2 }}
            proOptions={{ hideAttribution: false }}
          >
            <Background gap={20} color="var(--border)" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      </SnapshotAttemptsContext.Provider>
    </ReactFlowProvider>
  );
}

export function snapshotNodeCount(definition: unknown): number {
  return parseDefinition(definition).nodes.length;
}

function SnapshotNodeView({ id, data }: NodeProps<SnapshotNode>) {
  const openAttempts = useContext(SnapshotAttemptsContext);
  const entry = useOperatorEntry(data.operator);
  const accent = operatorAccent(data.operator, entry?.kind);
  const missing = useOperatorMissing(data.operator);
  const tone = snapshotTone(data.status);
  const statusLabel = snapshotStatusLabel(data.status);
  const duration = snapshotDuration(data.startedAt, data.finishedAt);
  const shownDuration = duration && duration !== "0ms" ? duration : null;
  const labeledBranch = isLabeledBranchNode({ data });
  const vertical = data.orientation === "vertical";
  const targetPosition = vertical ? Position.Top : Position.Left;
  const sourcePosition = vertical ? Position.Bottom : Position.Right;
  const manualMarks =
    data.status === "success"
      ? singleNodeManualMarks(id, data.markedSuccessBy, data.markedSuccessAt)
      : null;
  const marked = manualMarks !== null;
  const className = [
    "operator-node",
    "snapshot-node",
    data.operator === "start" ? "is-start" : "",
    labeledBranch ? "is-branch" : "",
    missing ? "is-missing" : "",
    data.selected ? "is-selected" : "",
    tone ? "is-run" : "",
    tone ? `is-run-${tone}` : "",
    marked ? "is-marked-success" : "",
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
    <Popover
      trigger="hover"
      content={
        <NodeHoverCard
          operatorName={data.operatorName}
          description={data.description}
          status={data.status}
          startedAt={data.startedAt}
          finishedAt={data.finishedAt}
          attemptNumber={data.attemptNumber}
          retryIndex={data.retryIndex}
          control={data.control}
          failureCause={data.failureCause}
          waitMessage={data.waitMessage}
          childRunId={data.childRunId}
          markedBy={marked ? data.markedSuccessBy : null}
          markedAt={marked ? data.markedSuccessAt : null}
          onLogs={() => openAttempts(id)}
        />
      }
    >
      <div
        aria-pressed={data.selected}
        className={className}
        data-missing={missing ? "true" : undefined}
        data-marked-success={marked ? "true" : undefined}
        data-orientation={data.orientation}
        data-testid={`snapshot-node-${id}`}
        style={{ ["--operator-accent" as string]: accent }}
      >
        <span className="operator-node__accent" aria-hidden="true" />
        <Handle type="target" position={targetPosition} isConnectable={false} style={handleStyle} />
        <div className="operator-node__body">
          <div className="operator-node__top">
            <span className="operator-node__icon" aria-hidden="true">
              <OperatorGlyph
                operator={data.operator}
                icon={
                  entry?.icon ||
                  (entry && !entry.builtin && entry.kind === "branch" ? "GitFork" : "")
                }
              />
            </span>
            <div className="operator-node__titles">
              <div className="operator-node__label" title={data.label}>
                {data.label}
              </div>
              <div className="operator-node__type">
                {missing
                  ? `Missing plugin · ${data.operator}`
                  : data.label === data.operatorName
                    ? "Operator"
                    : data.operatorName}
              </div>
            </div>
            {tone ? (
              <span
                className={`operator-node__dot is-run-${tone}${marked ? " is-marked-success" : ""}`}
                aria-hidden="true"
              />
            ) : null}
          </div>
          {statusLabel && tone ? (
            <div className={`operator-node__status is-run-${tone}`}>
              {tone === "skipped" ? (
                <SkipForward
                  data-skip-icon
                  aria-hidden="true"
                  className="operator-node__status-icon"
                />
              ) : null}
              <span>{statusLabel}</span>
              {manualMarks ? <ManualBadge manual={manualMarks} /> : null}
              {(data.status === "running" || data.status === "rescheduled") && !data.control ? (
                <Spin size="small" />
              ) : null}
              {shownDuration ? (
                <span className="operator-node__duration">{shownDuration}</span>
              ) : marked ? (
                <span className="operator-node__duration">—</span>
              ) : null}
            </div>
          ) : null}
          {data.control ? (
            <Tag color="default" style={{ marginInlineEnd: 0 }}>
              Control
            </Tag>
          ) : null}
          {data.status === "queued" && data.ready ? (
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              Ready
            </Tag>
          ) : null}
          {triggerRuleBadge(data.triggerRule) ? (
            <span data-testid={`run-trigger-rule-${id}`} style={{ display: "contents" }}>
              <Tag
                color="purple"
                style={{ marginInlineEnd: 0 }}
                title={`Trigger rule: ${triggerRuleDescription(triggerRuleOf(data.triggerRule))}`}
              >
                {triggerRuleBadge(data.triggerRule)}
              </Tag>
            </span>
          ) : null}
          {failureCauseLabel(data.failureCause) ? (
            <Tag
              color={data.failureCause === "timeout" ? "volcano" : "orange"}
              style={{ marginInlineEnd: 0 }}
            >
              {failureCauseLabel(data.failureCause)}
            </Tag>
          ) : null}
          {data.waitTag ? (
            <Tag color="gold" style={{ marginInlineEnd: 0 }}>
              {data.waitTag}
            </Tag>
          ) : null}
        </div>
        {labeledBranch ? (
          <>
            <span
              className="operator-node__port is-true"
              style={
                vertical
                  ? { top: "auto", right: "auto", bottom: 2, left: "36%", transform: "translateX(-50%)" }
                  : { top: "36%" }
              }
            >
              true
            </span>
            <span
              className="operator-node__port is-false"
              style={
                vertical
                  ? { top: "auto", right: "auto", bottom: 2, left: "72%", transform: "translateX(-50%)" }
                  : { top: "72%" }
              }
            >
              false
            </span>
            <Handle
              type="source"
              id="true"
              position={sourcePosition}
              style={{
                ...handleStyle,
                ...(vertical ? { left: "36%" } : { top: "36%" }),
                background: "var(--tone-success-dot)",
              }}
              isConnectable={false}
            />
            <Handle
              type="source"
              id="false"
              position={sourcePosition}
              style={{
                ...handleStyle,
                ...(vertical ? { left: "72%" } : { top: "72%" }),
                background: "var(--tone-failed-dot)",
              }}
              isConnectable={false}
            />
          </>
        ) : (
          <Handle type="source" position={sourcePosition} isConnectable={false} style={handleStyle} />
        )}
      </div>
    </Popover>
  );
}

type SnapshotTone =
  | "queued"
  | "running"
  | "rescheduled"
  | "success"
  | "failed"
  | "cancelled"
  | "skipped"
  | "checked";

function snapshotTone(status: string | null): SnapshotTone | null {
  switch (status) {
    case "pending":
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "rescheduled":
      return "rescheduled";
    case "success":
      return "success";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    default:
      return null;
  }
}

function snapshotStatusLabel(status: string | null): string | null {
  switch (status) {
    case "pending":
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "rescheduled":
      return "Rescheduled";
    case "success":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Skipped";
    default:
      return null;
  }
}

function snapshotDuration(start: string | null, end: string | null): string | null {
  if (!start || !end) return null;
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return formatShortDuration(ms);
}

function NodeHoverCard({
  operatorName,
  description,
  status,
  startedAt,
  finishedAt,
  attemptNumber,
  retryIndex,
  control,
  failureCause,
  waitMessage,
  childRunId,
  markedBy,
  markedAt,
  onLogs,
}: {
  operatorName: string;
  description: string | null;
  status: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  attemptNumber: number | null;
  retryIndex: number;
  control: boolean;
  failureCause: string | null;
  waitMessage: string | null;
  childRunId: number | null;
  markedBy: string | null;
  markedAt: string | null;
  onLogs: () => void;
}) {
  const failureLabel = failureCauseLabel(failureCause);
  const rows: Array<{ label: string; value: string }> = [
    { label: "Start", value: formatInMacau(startedAt) },
    { label: "End", value: formatInMacau(finishedAt) },
    { label: "Duration", value: formatDuration(startedAt, finishedAt) },
    { label: "Span", value: formatRange(startedAt, finishedAt) },
    { label: "Status", value: status ?? "no attempt" },
    { label: "Attempt", value: formatAttempt(attemptNumber) },
    { label: "Operator", value: operatorName },
  ];
  if (retryIndex > 0) rows.push({ label: "Retry", value: retryLabel(retryIndex) ?? String(retryIndex) });
  if (markedBy) {
    rows.push({ label: "Manual", value: `Marked by ${markedBy} · ${formatInMacau(markedAt)}` });
  }
  if (failureLabel) rows.push({ label: "Failure", value: failureLabel });
  if (control) rows.push({ label: "Class", value: "Control (inline)" });
  if (description) rows.push({ label: "Description", value: description });
  if (waitMessage) rows.push({ label: "Waiting", value: waitMessage });
  return (
    <div style={{ minWidth: 220, maxWidth: 360 }}>
      {rows.map((row) => (
        <div key={row.label} style={{ display: "flex", gap: 8, fontSize: 12, lineHeight: "20px" }}>
          <span style={{ width: 72, color: "var(--fg-secondary)" }}>{row.label}</span>
          <span style={{ color: "var(--foreground)" }}>{row.value}</span>
        </div>
      ))}
      {childRunId !== null ? (
        <div style={{ display: "flex", gap: 8, fontSize: 12, lineHeight: "20px" }}>
          <span style={{ width: 72, color: "var(--fg-secondary)" }}>Child run</span>
          <Link
            href={`/runs/${childRunId}`}
            data-testid="snapshot-triggered-run-link"
            style={{ color: "#2563eb", textDecoration: "underline" }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            {`Triggered Run #${childRunId}`}
          </Link>
        </div>
      ) : null}
      <Button
        size="small"
        style={{ marginTop: 8 }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onLogs();
        }}
      >
        Logs
      </Button>
    </div>
  );
}

export function snapshotFlow(
  definition: unknown,
  attempts: AttemptRef[],
  selectedNodeId: string | null,
  orientation: SnapshotOrientation = "horizontal",
) {
  const parsed = parseDefinition(definition);
  const verticalPositions =
    orientation === "vertical" ? autoLayoutVertical(parsed.nodes, parsed.edges) : null;
  const nodes: SnapshotNode[] = parsed.nodes.map((node) => {
    const attempt = attemptForNode(attempts, node.id);
    const operatorName = snapshotNodeLabel(node.operator, undefined);
    return {
      id: node.id,
      type: "snapshot",
      position: verticalPositions?.get(node.id) ?? node.position,
      draggable: false,
      connectable: false,
      selectable: false,
      deletable: false,
      focusable: false,
      data: {
        label: snapshotNodeLabel(node.operator, node.display_name),
        operator: node.operator,
        config: node.config,
        operatorName,
        description: node.description?.trim() ? node.description.trim() : null,
        status: attempt?.status ?? null,
        selected: node.id === selectedNodeId,
        startedAt: attempt?.started_at ?? null,
        finishedAt: attempt?.finished_at ?? null,
        attemptNumber: attempt?.attempt_number ?? null,
        retryIndex: attempt?.retry_index ?? 0,
        control: node.operator === "start" || node.operator === "branch",
        ready: Boolean(attempt?.ready),
        triggerRule: node.trigger_rule,
        failureCause: attempt?.failure_cause ?? null,
        waitTag: connectionWaitTag(attempt),
        waitMessage: attempt?.connection_wait?.message ?? null,
        childRunId: triggerChildRunId(attempt),
        markedSuccessBy: attempt?.marked_success_by ?? null,
        markedSuccessAt: attempt?.marked_success_at ?? null,
        orientation,
      },
    };
  });
  return {
    nodes,
    edges: parsed.edges.map((edge) => ({
      id: edgeId(edge.source, edge.target),
      source: edge.source,
      target: edge.target,
      ...labeledEdgeProps(edge.label),
      deletable: false,
      selectable: false,
      focusable: false,
      reconnectable: false,
    })),
  };
}

function formatAttempt(attemptNumber: number | null): string {
  if (attemptNumber === null) return "—";
  return `${attemptNumber}`;
}

function formatRange(start: string | null, end: string | null): string {
  if (!start && !end) return "—";
  return `${formatInMacau(start)} – ${formatInMacau(end)}`;
}

function formatDuration(start: string | null, end: string | null): string {
  if (!start || !end) return "—";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} min ${rest} s`;
}
