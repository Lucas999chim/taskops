"use client";

import { operatorLabel, type NodeOperator, type OperatorConfig } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { Handle, Position, type NodeProps } from "@xyflow/react";

const SUMMARY_LIMIT = 42;

export function OperatorNode({ id, data, selected }: NodeProps<OperatorFlowNode>) {
  const summary = operatorSummary(data.operator, data.config);
  const typeLabel = operatorLabel(data.operator);
  const customName = data.displayName?.trim() ?? "";
  const title = customName || typeLabel;
  const className = [
    "operator-node",
    data.operator === "start" ? "is-start" : "",
    data.operator === "branch" ? "is-branch" : "",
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
      <div className="operator-node__label" title={title}>
        {title}
      </div>
      {customName ? <div className="operator-node__type">{typeLabel}</div> : null}
      <div className="operator-node__id">{`ID ${id}`}</div>
      {summary ? <div className="operator-node__summary">{summary}</div> : null}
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

function branchSummary(config: OperatorConfig): string | null {
  const field = config.left_field?.trim();
  if (!field) return null;
  return clip(`${field} ${config.op ?? "=="} ${formatLiteral(config.right)}`);
}

function formatLiteral(value: OperatorConfig["right"]): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  return "";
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
    case "branch":
      return branchSummary(config);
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
