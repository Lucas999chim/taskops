"use client";

import { useEffect, useRef } from "react";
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

export type NodeFocus = {
  id: string;
  seq: number;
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
  nodeFocus?: NodeFocus | null;
  hint?: CanvasHint | null;
  readOnly?: boolean;
};

const READABLE_ZOOM = 0.85;
const FOCUS_NODE_WIDTH = 180;
const FOCUS_NODE_HEIGHT = 44;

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
  nodeFocus = null,
  hint,
  readOnly = false,
}: CanvasProps) {
  const flow = useReactFlow<OperatorFlowNode>();
  const appliedFocus = useRef<number | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: 0.2 });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [flow, fitToken]);

  useEffect(() => {
    if (!nodeFocus || appliedFocus.current === nodeFocus.seq) return;
    const id = nodeFocus.id;
    const seq = nodeFocus.seq;
    const node = nodes.find((item) => item.id === id);
    if (!node) return;
    const timer = window.setTimeout(() => {
      appliedFocus.current = seq;
      const live = flow.getNode(id);
      const width = positiveSize(live?.measured?.width) ?? FOCUS_NODE_WIDTH;
      const height = positiveSize(live?.measured?.height) ?? FOCUS_NODE_HEIGHT;
      const zoom = flow.getZoom();
      void flow.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
        zoom: zoom < READABLE_ZOOM ? READABLE_ZOOM : zoom,
        duration: 200,
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [flow, nodeFocus, nodes]);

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
      <Background gap={20} color="var(--border)" />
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

function positiveSize(value: number | undefined): number | undefined {
  if (typeof value !== "number" || value <= 0) return undefined;
  return value;
}
