"use client";

import { useCanvasRun } from "@/components/CanvasRunWatch";
import { canvasToneLabel } from "@/lib/attemptStatus";
import { operatorLabel } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { Handle, Position, type NodeProps } from "@xyflow/react";

export function OperatorNode({ id, data, selected }: NodeProps<OperatorFlowNode>) {
  const watched = useCanvasRun();
  const tone = watched?.marks.get(id);
  const typeLabel = operatorLabel(data.operator);
  const customName = data.displayName?.trim() ?? "";
  const title = customName || typeLabel;
  const statusLabel = tone ? canvasToneLabel(tone) : null;
  const className = [
    "operator-node",
    data.operator === "start" ? "is-start" : "",
    data.operator === "branch" ? "is-branch" : "",
    selected ? "is-selected" : "",
    tone ? "is-run" : "",
    tone ? `is-run-${tone}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const handleStyle = {
    width: 8,
    height: 8,
    border: "2px solid var(--surface)",
    background: selected ? "#2563EB" : "var(--fg-muted)",
  };

  return (
    <div className={className}>
      <Handle type="target" position={Position.Left} style={handleStyle} />
      <div className="operator-node__label" title={title}>
        {title}
      </div>
      {customName ? <div className="operator-node__type">{typeLabel}</div> : null}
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
          {statusLabel}
        </button>
      ) : null}
      {data.operator === "branch" ? (
        <>
          <span className="operator-node__port" style={{ top: "38%" }}>
            true
          </span>
          <span className="operator-node__port" style={{ top: "72%" }}>
            false
          </span>
          <Handle id="true" type="source" position={Position.Right} style={{ ...handleStyle, top: "38%" }} />
          <Handle id="false" type="source" position={Position.Right} style={{ ...handleStyle, top: "72%" }} />
        </>
      ) : (
        <Handle type="source" position={Position.Right} style={handleStyle} />
      )}
    </div>
  );
}
