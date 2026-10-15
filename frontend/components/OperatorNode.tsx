"use client";

import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { OperatorFlowNode } from "@/lib/dagFlow";

export function OperatorNode({ id, data, selected }: NodeProps<OperatorFlowNode>) {
  return (
    <div
      style={{
        minWidth: 148,
        padding: "8px 12px",
        borderRadius: 8,
        background: data.operator === "start" ? "#F0FDF4" : "#FFFFFF",
        border: selected
          ? "1px solid #2563EB"
          : data.operator === "start"
            ? "1px solid #86EFAC"
            : "1px solid #E5E7EB",
        boxShadow: selected ? "0 0 0 3px #EFF6FF" : "none",
      }}
    >
      <Handle type="target" position={Position.Left} />
      <div style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{id}</div>
      <div style={{ fontSize: 14, lineHeight: "22px", fontWeight: 600, color: "#111827" }}>
        {data.operator === "start" ? "Start" : data.operator}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
