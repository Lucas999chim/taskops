"use client";

import { parseDefinition } from "@/lib/dagDefinition";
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
import { useMemo } from "react";

type AttemptStatus = "queued" | "running" | "success" | "failed" | "cancelled";

type SnapshotNodeData = {
  operator: string;
  status: AttemptStatus | null;
};

type SnapshotNode = Node<SnapshotNodeData, "snapshot">;

type AttemptRef = {
  id: number;
  node_id: string | null;
  attempt_number: number;
  status: string;
  read_only: boolean;
};

const nodeTypes = { snapshot: SnapshotNodeView };

export function RunSnapshotDiagram({
  definition,
  attempts,
  runStatus,
  onOpenNode,
}: {
  definition: unknown;
  attempts: AttemptRef[];
  runStatus: string;
  onOpenNode: (nodeId: string) => void;
}) {
  const flow = useMemo(
    () => snapshotFlow(definition, attempts, runStatus),
    [definition, attempts, runStatus],
  );

  if (flow.nodes.length === 0) {
    return null;
  }

  return (
    <ReactFlowProvider>
      <div className="run-snapshot">
        <ReactFlow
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
          onNodeClick={(_event, node) => onOpenNode(node.id)}
          fitView
          proOptions={{ hideAttribution: false }}
        >
          <Background gap={20} color="#E5E7EB" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </ReactFlowProvider>
  );
}

export function snapshotNodeCount(definition: unknown): number {
  return parseDefinition(definition).nodes.length;
}

export function attemptIdForNode(attempts: AttemptRef[], nodeId: string): number | null {
  return currentAttempt(attempts, nodeId)?.id ?? null;
}

function SnapshotNodeView({ id, data }: NodeProps<SnapshotNode>) {
  const accent = data.status ? statusColor(data.status) : "#E5E7EB";
  return (
    <div
      style={{
        minWidth: 148,
        padding: "8px 12px",
        borderRadius: 8,
        background: data.operator === "start" ? "#F0FDF4" : "#FFFFFF",
        border: `1px solid ${accent}`,
        cursor: "pointer",
      }}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{id}</div>
      <div style={{ fontSize: 14, lineHeight: "22px", fontWeight: 600, color: "#111827" }}>
        {data.operator === "start" ? "Start" : data.operator}
      </div>
      <div style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>
        {data.status ?? "no attempt"}
      </div>
      {data.operator === "branch" ? (
        <>
          <Handle type="source" id="true" position={Position.Right} style={{ top: "35%" }} isConnectable={false} />
          <Handle type="source" id="false" position={Position.Right} style={{ top: "70%" }} isConnectable={false} />
        </>
      ) : (
        <Handle type="source" position={Position.Right} isConnectable={false} />
      )}
    </div>
  );
}

function snapshotFlow(definition: unknown, attempts: AttemptRef[], runStatus: string) {
  const parsed = parseDefinition(definition);
  const nodes: SnapshotNode[] = parsed.nodes.map((node) => {
    const attempt = currentAttempt(attempts, node.id);
    const pending = runStatus === "queued" || runStatus === "running" ? "queued" : null;
    const status = attempt ? asAttemptStatus(attempt.status) : pending;
    return {
      id: node.id,
      type: "snapshot",
      position: node.position,
      draggable: false,
      connectable: false,
      selectable: false,
      deletable: false,
      focusable: false,
      data: { operator: node.operator, status },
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

function currentAttempt(attempts: AttemptRef[], nodeId: string): AttemptRef | null {
  let chosen: AttemptRef | null = null;
  for (const attempt of attempts) {
    if (attempt.node_id !== nodeId) continue;
    if (chosen === null || preferAttempt(attempt, chosen)) chosen = attempt;
  }
  return chosen;
}

function preferAttempt(candidate: AttemptRef, current: AttemptRef): boolean {
  if (!candidate.read_only && current.read_only) return true;
  if (candidate.read_only && !current.read_only) return false;
  return candidate.attempt_number >= current.attempt_number;
}

function asAttemptStatus(status: string): AttemptStatus | null {
  if (isAttemptStatus(status)) return status;
  return null;
}

function isAttemptStatus(status: string): status is AttemptStatus {
  switch (status) {
    case "queued":
    case "running":
    case "success":
    case "failed":
    case "cancelled":
      return true;
    default:
      return false;
  }
}

function statusColor(status: AttemptStatus): string {
  switch (status) {
    case "queued":
      return "#D1D5DB";
    case "running":
      return "#2563EB";
    case "success":
      return "#16A34A";
    case "failed":
      return "#DC2626";
    case "cancelled":
      return "#D97706";
    default: {
      const unexpected: never = status;
      return unexpected;
    }
  }
}
