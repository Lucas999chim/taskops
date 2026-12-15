import type { Edge, Node } from "@xyflow/react";
import {
  START_OPERATOR,
  type DagDefinition,
  type DagEdge,
  type OperatorConfig,
  defaultConfig,
  definitionError,
  isOperator,
  operatorLabel,
  parseDefinition,
  serializeDefinition,
  wouldCycle,
} from "@/lib/dagDefinition";
import type { InputField, TaskVariable } from "@/lib/runInputs";
import type { TriggerRule } from "@/lib/triggerRule";
import {
  initialConfigFromParams,
  type OperatorCatalogEntry,
} from "@/lib/operatorCatalog";

export type OperatorNodeData = {
  operator: string;
  config: OperatorConfig;
  passOutput: boolean;
  /** Optional canvas label; falls back to the operator type when blank. Never used as an id. */
  displayName?: string;
  /** Optional note. Blank is omitted when the canvas is saved. */
  description?: string;
  /** Airflow-style rule. Undefined is the default all_success. */
  triggerRule?: TriggerRule;
  inputs: InputField[];
};

export type OperatorFlowNode = Node<OperatorNodeData, "operator">;

export function flowFromDefinition(raw: unknown): {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
} {
  const definition = parseDefinition(raw);
  const nodes = definition.nodes.map((node) => ({
    id: node.id,
    type: "operator" as const,
    position: node.position,
    deletable: node.operator !== START_OPERATOR,
    data: {
      operator: node.operator,
      config: node.config,
      passOutput: node.pass_output_to_downstream,
      displayName: node.display_name,
      description: node.description,
      triggerRule: node.trigger_rule,
      inputs: node.inputs,
    },
  }));
  return {
    nodes: ensureStartNode(nodes),
    variables: definition.variables,
    edges: definition.edges.map((edge) => ({
      id: edgeId(edge.source, edge.target),
      source: edge.source,
      target: edge.target,
      ...labeledEdgeProps(edge.label),
    })),
  };
}

export function ensureStartNode(nodes: OperatorFlowNode[]): OperatorFlowNode[] {
  if (nodes.some((node) => node.data.operator === START_OPERATOR)) return nodes;
  const used = new Set(nodes.map((node) => node.id));
  let id = "start";
  if (used.has(id)) id = "start-node";
  return [
    {
      id,
      type: "operator" as const,
      position: { x: 40, y: 120 },
      deletable: false,
      data: {
        operator: START_OPERATOR,
        config: {},
        passOutput: false,
        displayName: "Start",
        inputs: [],
      },
    },
    ...nodes,
  ];
}

export function canvasSignature(
  nodes: OperatorFlowNode[],
  edges: Edge[],
  variables: TaskVariable[],
): string {
  return JSON.stringify(serializeDefinition(definitionFromFlow(nodes, edges, variables)));
}

export function definitionFromFlow(
  nodes: OperatorFlowNode[],
  edges: Edge[],
  variables: TaskVariable[],
): DagDefinition {
  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      operator: node.data.operator,
      display_name: node.data.displayName?.trim() || operatorLabel(node.data.operator),
      description: node.data.description,
      ...(node.data.triggerRule && node.data.triggerRule !== "all_success"
        ? { trigger_rule: node.data.triggerRule }
        : {}),
      pass_output_to_downstream: node.data.passOutput,
      config: node.data.config,
      inputs: node.data.inputs ?? [],
      position: node.position,
    })),
    edges: edges
      .filter((edge) => edge.source && edge.target)
      .map((edge) => {
        const label = edgeLabel(edge);
        return label
          ? { source: edge.source, target: edge.target, label }
          : { source: edge.source, target: edge.target };
      }),
    variables,
  };
}

export function publishError(
  nodes: OperatorFlowNode[],
  edges: Edge[],
  variables: TaskVariable[],
): string | null {
  return definitionError(definitionFromFlow(nodes, edges, variables));
}

export function nextNodeId(nodes: OperatorFlowNode[]): string {
  const used = new Set(nodes.map((node) => node.id));
  let index = nodes.length + 1;
  while (used.has(`n${index}`)) index += 1;
  return `n${index}`;
}

export function canConnect(
  nodes: OperatorFlowNode[],
  edges: Edge[],
  source: string | null,
  target: string | null,
  sourceHandle?: string | null,
): boolean {
  if (!source || !target || source === target) return false;
  if (edges.some((edge) => edge.source === source && edge.target === target)) return false;
  const sourceNode = nodes.find((node) => node.id === source);
  const labeledBranch =
    sourceNode?.data.operator === "branch" ||
    (sourceNode?.data.operator === "sql_branch" && sourceNode.data.config.mode !== "node_id");
  if (labeledBranch) {
    if (sourceHandle !== "true" && sourceHandle !== "false") return false;
    const used = edges.filter((edge) => edge.source === source).map((edge) => edgeLabel(edge));
    if (used.includes(sourceHandle) || used.length >= 2) return false;
  }
  const existing: DagEdge[] = edges.map((edge) => ({ source: edge.source, target: edge.target }));
  return !wouldCycle(existing, { source, target });
}

export function edgeLabel(edge: Edge): "true" | "false" | undefined {
  return branchHandle(edge.label) ?? branchHandle(edge.sourceHandle);
}

function branchHandle(value: unknown): "true" | "false" | undefined {
  if (value === "true" || value === "false") return value;
  return undefined;
}

export function labeledEdgeProps(label: "true" | "false" | undefined): {
  label?: "true" | "false";
  sourceHandle?: "true" | "false";
  labelStyle?: { fill: string; fontWeight: number; fontSize: number };
  labelBgStyle?: { fill: string };
  labelBgPadding?: [number, number];
  labelBgBorderRadius?: number;
} {
  if (!label) return {};
  return {
    label,
    sourceHandle: label,
    labelStyle: { fill: "#374151", fontWeight: 600, fontSize: 12 },
    labelBgStyle: { fill: "#ffffff" },
    labelBgPadding: [4, 2],
    labelBgBorderRadius: 4,
  };
}

export function edgeId(source: string, target: string): string {
  return `${source}->${target}`;
}

/** Deep-copy JSON-like config values so pasted nodes never share arrays or objects. */
export function cloneConfigValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneConfigValue(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = cloneConfigValue(item);
    }
    return copy as T;
  }
  return value;
}

/** Data for a pasted node, including its trigger rule and deep-copied config. */
export function pastedNodeData(source: OperatorFlowNode): OperatorNodeData {
  return {
    operator: source.data.operator,
    config: cloneConfigValue(source.data.config),
    passOutput: source.data.passOutput,
    displayName: source.data.displayName,
    description: source.data.description,
    triggerRule: source.data.triggerRule,
    inputs: [],
  };
}

export function freshNode(
  operator: string,
  index: number,
  entry?: Pick<OperatorCatalogEntry, "label" | "params"> | null,
): OperatorFlowNode {
  const builtin = isOperator(operator);
  return {
    id: `n${index}`,
    type: "operator" as const,
    position: { x: 80 + ((index - 1) % 4) * 220, y: 80 + Math.floor((index - 1) / 4) * 120 },
    data: {
      operator,
      // Built-ins keep their full default config; catalog params only describe
      // the fields a form shows, not defaults such as mode/format/op.
      config:
        builtin || !entry
          ? defaultConfig(operator)
          : initialConfigFromParams(entry.params),
      passOutput: false,
      displayName: builtin
        ? operatorLabel(operator)
        : entry?.label || operatorLabel(operator),
      inputs: [],
    },
  };
}
