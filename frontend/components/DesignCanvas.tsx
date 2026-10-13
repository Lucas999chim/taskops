"use client";

import { Background, Controls, Panel, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";

export function DesignCanvas() {
  return (
    <ReactFlow
      nodes={[]}
      edges={[]}
      fitView
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      proOptions={{ hideAttribution: false }}
    >
      <Background gap={20} />
      <Controls showInteractive={false} />
      <Panel position="top-left">
        <span className="canvas-hint">空画布，节点尚未实现</span>
      </Panel>
    </ReactFlow>
  );
}
