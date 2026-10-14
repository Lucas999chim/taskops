import type { Edge, Node } from "@xyflow/react";
import {
  START_OPERATOR,
  type DagDefinition,
  type DagEdge,
  type OperatorConfig,
  type OperatorName,
  defaultConfig,
  definitionError,
  parseDefinition,
  serializeDefinition,
  wouldCycle,
} from "@/lib/dagDefinition";

export type OperatorNodeData = {
  operator: OperatorName | typeof START_OPERATOR;
  config: OperatorConfig;
  passOutput: boolean;
};

export type OperatorFlowNode = Node<OperatorNodeData, "operator">;

export function flowFromDefinition(raw: unknown): { nodes: OperatorFlowNode[]; edges: Edge[] } {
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
    },
  }));
  return {
    nodes: ensureStartNode(nodes),
    edges: definition.edges.map((edge) => ({
      id: edgeId(edge.source, edge.target),
      source: edge.source,
      target: edge.target,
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
      data: { operator: START_OPERATOR, config: {}, passOutput: false },
    },
    ...nodes,
  ];
}

export function definitionFromFlow(nodes: OperatorFlowNode[], edges: Edge[]): DagDefinition {
  return serializeDefinition({
    nodes: nodes.map((node) => ({
      id: node.id,
      operator: node.data.operator,
      pass_output_to_downstream: node.data.passOutput,
      config: node.data.config,
      position: node.position,
    })),
    edges: edges
      .filter((edge) => edge.source && edge.target)
      .map((edge) => ({ source: edge.source, target: edge.target })),
  });
}

export function publishError(nodes: OperatorFlowNode[], edges: Edge[]): string | null {
  return definitionError(definitionFromFlow(nodes, edges));
}

export function nextNodeId(nodes: OperatorFlowNode[]): string {
  const used = new Set(nodes.map((node) => node.id));
  let index = nodes.length + 1;
  while (used.has(`n${index}`)) index += 1;
  return `n${index}`;
}

export function canConnect(edges: Edge[], source: string | null, target: string | null): boolean {
  if (!source || !target || source === target) return false;
  if (edges.some((edge) => edge.source === source && edge.target === target)) return false;
  const existing: DagEdge[] = edges.map((edge) => ({ source: edge.source, target: edge.target }));
  return !wouldCycle(existing, { source, target });
}

export function edgeId(source: string, target: string): string {
  return `${source}->${target}`;
}

export function freshNode(operator: OperatorName, index: number): OperatorFlowNode {
  return {
    id: `n${index}`,
    type: "operator" as const,
    position: { x: 80 + ((index - 1) % 4) * 220, y: 80 + Math.floor((index - 1) / 4) * 120 },
    data: { operator, config: defaultConfig(operator), passOutput: false },
  };
}
