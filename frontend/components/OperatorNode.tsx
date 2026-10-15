"use client";

import { operatorLabel, type NodeOperator, type OperatorConfig } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { Handle, Position, type NodeProps } from "@xyflow/react";

const SUMMARY_LIMIT = 42;

export function OperatorNode({ id, data, selected }: NodeProps<OperatorFlowNode>) {
  const summary = operatorSummary(data.operator, data.config);
  const className = [
    "operator-node",
    data.operator === "start" ? "is-start" : "",
    selected ? "is-selected" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const handleStyle = {
    width: 8,
    height: 8,
    border: "2px solid #FFFFFF",
    background: selected ? "#2563EB" : "#9CA3AF",
  };

  return (
    <div className={className}>
      <Handle type="target" position={Position.Left} style={handleStyle} />
      <div className="operator-node__label">{operatorLabel(data.operator)}</div>
      <div className="operator-node__id">{`ID ${id}`}</div>
      {summary ? <div className="operator-node__summary">{summary}</div> : null}
      <Handle type="source" position={Position.Right} style={handleStyle} />
    </div>
  );
}

function operatorSummary(operator: NodeOperator, config: OperatorConfig): string | null {
  switch (operator) {
    case "start":
      return null;
    case "bash":
      return clip(config.command);
    case "python":
      return clip(config.code);
    case "ssh":
      return joinSummary(config.host, config.command);
    case "sql_execute":
      return joinSummary(config.data_source, config.sql);
    case "timedelta":
      return typeof config.seconds === "number" ? `${config.seconds}s` : null;
    default: {
      const unknown: never = operator;
      return unknown;
    }
  }
}

function clip(value: string | undefined): string | null {
  if (!value) return null;
  const line = value
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return null;
  return line.length > SUMMARY_LIMIT ? `${line.slice(0, SUMMARY_LIMIT - 1)}…` : line;
}

function joinSummary(primary: string | undefined, secondary: string | undefined): string | null {
  const head = primary?.trim() ? primary.trim() : null;
  const tail = clip(secondary);
  if (head && tail) return clip(`${head} · ${tail}`);
  return head ?? tail;
}
