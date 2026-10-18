"use client";

import { useEffect } from "react";
import {
  Background,
  Controls,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type OnEdgesChange,
  type OnNodesChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { OperatorNode } from "@/components/OperatorNode";
import { canConnect, type OperatorFlowNode } from "@/lib/dagFlow";

const nodeTypes = { operator: OperatorNode };

export type CanvasHint = {
  title: string;
  steps: readonly string[];
};

type CanvasProps = {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  onNodesChange: OnNodesChange<OperatorFlowNode>;
  onEdgesChange: OnEdgesChange;
  onConnect: (connection: Connection) => void;
  onSelect: (nodeId: string | null) => void;
  onInspect?: (nodeId: string) => void;
  fitToken: number;
  hint?: CanvasHint | null;
  readOnly?: boolean;
};

export function DesignCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}

function CanvasInner({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onSelect,
  onInspect,
  fitToken,
  hint,
  readOnly = false,
}: CanvasProps) {
  const flow = useReactFlow();

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: 0.2 });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [flow, fitToken]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      nodesDraggable={!readOnly}
      nodesConnectable={!readOnly}
      onNodesChange={
        readOnly
          ? (changes) => onNodesChange(changes.filter((change) => change.type === "select"))
          : onNodesChange
      }
      onEdgesChange={
        readOnly
          ? (changes) => onEdgesChange(changes.filter((change) => change.type === "select"))
          : onEdgesChange
      }
      onConnect={readOnly ? () => undefined : onConnect}
      onNodeClick={(event, node) => {
        onSelect(node.id);
        const target = event.target;
        if (target instanceof Element && target.closest(".react-flow__handle")) return;
        onInspect?.(node.id);
      }}
      onPaneClick={() => onSelect(null)}
      isValidConnection={(connection) =>
        canConnect(nodes, edges, connection.source, connection.target, connection.sourceHandle)
      }
      deleteKeyCode={readOnly ? null : ["Backspace", "Delete"]}
      fitView
      proOptions={{ hideAttribution: false }}
    >
      <Background gap={20} color="#E5E7EB" />
      <Controls showInteractive={false} />
      {hint ? (
        <Panel position="top-left">
          <div className="canvas-hint">
            <p className="canvas-hint__title">{hint.title}</p>
            <ol>
              {hint.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        </Panel>
      ) : null}
    </ReactFlow>
  );
}
