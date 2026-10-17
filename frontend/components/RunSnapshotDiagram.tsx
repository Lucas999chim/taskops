"use client";

import {
  attemptIdForNode,
  attemptStatusColor,
  nodeAttemptStatus,
  type AttemptRef,
  type AttemptStatus,
} from "@/lib/attemptStatus";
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
import { createContext, useContext, useMemo } from "react";

type SnapshotNodeData = {
  operator: string;
  status: AttemptStatus | null;
};

type SnapshotNode = Node<SnapshotNodeData, "snapshot">;

const nodeTypes = { snapshot: SnapshotNodeView };

const SnapshotAttemptsContext = createContext<(nodeId: string) => void>(() => undefined);

export { attemptIdForNode };

export function RunSnapshotDiagram({
  definition,
  attempts,
  runStatus,
  onOpenNode,
  onOpenAttempts,
}: {
  definition: unknown;
  attempts: AttemptRef[];
  runStatus: string;
  onOpenNode: (nodeId: string) => void;
  onOpenAttempts: (nodeId: string) => void;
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
      <SnapshotAttemptsContext.Provider value={onOpenAttempts}>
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
      </SnapshotAttemptsContext.Provider>
    </ReactFlowProvider>
  );
}

export function snapshotNodeCount(definition: unknown): number {
  return parseDefinition(definition).nodes.length;
}

function SnapshotNodeView({ id, data }: NodeProps<SnapshotNode>) {
  const openAttempts = useContext(SnapshotAttemptsContext);
  const accent = data.status ? attemptStatusColor(data.status) : "#E5E7EB";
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
      <button
        type="button"
        aria-label={`Attempts for ${id}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          openAttempts(id);
        }}
        style={{
          marginTop: 4,
          padding: 0,
          border: 0,
          background: "transparent",
          color: "#2563EB",
          fontSize: 12,
          lineHeight: "20px",
          cursor: "pointer",
        }}
      >
        Logs
      </button>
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
    const status = nodeAttemptStatus(attempts, node.id, runStatus);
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

