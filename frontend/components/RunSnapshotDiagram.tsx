"use client";

import {
  attemptForNode,
  attemptIdForNode,
  connectionWaitTag,
  failureCauseLabel,
  retryLabel,
  snapshotNodeBorder,
  snapshotNodeLabel,
  type AttemptRef,
} from "@/lib/attemptStatus";
import { parseDefinition } from "@/lib/dagDefinition";
import { formatInMacau } from "@/lib/runDisplay";
import { edgeId, labeledEdgeProps } from "@/lib/dagFlow";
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
import { createContext, useContext, useMemo } from "react";

type SnapshotNodeData = {
  label: string;
  operator: string;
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
  failureCause: string | null;
  waitTag: string | null;
  waitMessage: string | null;
};

type SnapshotNode = Node<SnapshotNodeData, "snapshot">;

const nodeTypes = { snapshot: SnapshotNodeView };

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
}: {
  definition: unknown;
  attempts: AttemptRef[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  onOpenAttempts: (nodeId: string) => void;
  className?: string;
  fitToken?: number;
}) {
  const flow = useMemo(
    () => snapshotFlow(definition, attempts, selectedNodeId),
    [definition, attempts, selectedNodeId],
  );

  if (flow.nodes.length === 0) {
    return null;
  }

  return (
    <ReactFlowProvider>
      <SnapshotAttemptsContext.Provider value={onOpenAttempts}>
        <div className={`run-snapshot${className ? ` ${className}` : ""}`}>
          <ReactFlow
            key={fitToken}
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
            fitView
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
  const border = snapshotNodeBorder(data.status);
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
          onLogs={() => openAttempts(id)}
        />
      }
    >
      <div
        aria-pressed={data.selected}
        style={{
          minWidth: 148,
          padding: "8px 12px",
          borderRadius: 8,
          background: "var(--surface)",
          border: `1px ${border.dashed ? "dashed" : "solid"} ${border.color}`,
          boxShadow: data.selected ? "0 0 0 2px var(--foreground)" : undefined,
          cursor: "pointer",
        }}
      >
        <Handle type="target" position={Position.Left} isConnectable={false} />
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 14,
            lineHeight: "22px",
            fontWeight: 600,
            color: "var(--foreground)",
          }}
        >
          <span>{data.label}</span>
          {data.status === "running" && !data.control ? <Spin size="small" /> : null}
        </div>
        {data.control ? (
          <Tag color="default" style={{ marginTop: 4, marginInlineEnd: 0 }}>
            Control
          </Tag>
        ) : null}
        {data.status === "queued" && data.ready ? (
          <Tag color="blue" style={{ marginTop: 4, marginInlineEnd: 0 }}>
            Ready
          </Tag>
        ) : null}
        {failureCauseLabel(data.failureCause) ? (
          <Tag
            color={data.failureCause === "timeout" ? "volcano" : "orange"}
            style={{ marginTop: 4, marginInlineEnd: 0 }}
          >
            {failureCauseLabel(data.failureCause)}
          </Tag>
        ) : null}
        {data.waitTag ? (
          <Tag color="gold" style={{ marginTop: 4, marginInlineEnd: 0 }}>
            {data.waitTag}
          </Tag>
        ) : null}
        {data.operator === "branch" ? (
          <>
            <Handle type="source" id="true" position={Position.Right} style={{ top: "35%" }} isConnectable={false} />
            <Handle type="source" id="false" position={Position.Right} style={{ top: "70%" }} isConnectable={false} />
          </>
        ) : (
          <Handle type="source" position={Position.Right} isConnectable={false} />
        )}
      </div>
    </Popover>
  );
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

function snapshotFlow(definition: unknown, attempts: AttemptRef[], selectedNodeId: string | null) {
  const parsed = parseDefinition(definition);
  const nodes: SnapshotNode[] = parsed.nodes.map((node) => {
    const attempt = attemptForNode(attempts, node.id);
    const operatorName = snapshotNodeLabel(node.operator, undefined);
    return {
      id: node.id,
      type: "snapshot",
      position: node.position,
      draggable: false,
      connectable: false,
      selectable: false,
      deletable: false,
      focusable: false,
      data: {
        label: snapshotNodeLabel(node.operator, node.display_name),
        operator: node.operator,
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
        failureCause: attempt?.failure_cause ?? null,
        waitTag: connectionWaitTag(attempt),
        waitMessage: attempt?.connection_wait?.message ?? null,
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
  return `#${attemptNumber}`;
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
