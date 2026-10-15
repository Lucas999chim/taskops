export const OPERATORS = ["bash", "python", "ssh", "sql_execute", "timedelta"] as const;

export const START_OPERATOR = "start";

export type OperatorName = (typeof OPERATORS)[number];

export type NodeOperator = OperatorName | typeof START_OPERATOR;

export type OperatorConfig = {
  command?: string;
  code?: string;
  cwd?: string;
  sql?: string;
  data_source?: string;
  host?: string;
  seconds?: number;
  timeout_seconds?: number;
  env?: Record<string, string>;
};

export type DagNode = {
  id: string;
  operator: NodeOperator;
  pass_output_to_downstream: boolean;
  config: OperatorConfig;
  position: { x: number; y: number };
};

export type DagEdge = { source: string; target: string };

export type DagDefinition = {
  nodes: DagNode[];
  edges: DagEdge[];
};

export function isOperator(value: string): value is OperatorName {
  return (OPERATORS as readonly string[]).includes(value);
}

export function operatorLabel(operator: NodeOperator): string {
  switch (operator) {
    case "start":
      return "Start";
    case "bash":
      return "Bash";
    case "python":
      return "Python";
    case "ssh":
      return "SSH";
    case "sql_execute":
      return "SQL execute";
    case "timedelta":
      return "Timedelta";
    default: {
      const unknown: never = operator;
      return unknown;
    }
  }
}

export function defaultConfig(operator: OperatorName): OperatorConfig {
  if (operator === "python") return { code: "" };
  if (operator === "sql_execute") return { data_source: "", sql: "" };
  if (operator === "ssh") return { host: "", command: "" };
  if (operator === "timedelta") return { seconds: 1 };
  return { command: "" };
}

export function parseDefinition(raw: unknown): DagDefinition {
  if (!raw || typeof raw !== "object") return { nodes: [], edges: [] };
  const record = raw as { nodes?: unknown; edges?: unknown };
  const nodes: DagNode[] = [];
  const seen = new Set<string>();
  if (Array.isArray(record.nodes)) {
    record.nodes.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const node = item as Record<string, unknown>;
      const id = typeof node.id === "string" ? node.id : "";
      const operator = typeof node.operator === "string" ? node.operator : "";
      if (!id || seen.has(id)) return;
      if (operator === START_OPERATOR) {
        seen.add(id);
        nodes.push({
          id,
          operator: START_OPERATOR,
          pass_output_to_downstream: false,
          config: {},
          position: readPosition(node.position, index),
        });
        return;
      }
      if (!isOperator(operator)) return;
      seen.add(id);
      const position = readPosition(node.position, index);
      nodes.push({
        id,
        operator,
        pass_output_to_downstream: node.pass_output_to_downstream === true,
        config: readConfig(operator, node.config),
        position,
      });
    });
  }
  const edges: DagEdge[] = [];
  const ids = new Set(nodes.map((node) => node.id));
  if (Array.isArray(record.edges)) {
    for (const item of record.edges) {
      if (!item || typeof item !== "object") continue;
      const edge = item as Record<string, unknown>;
      const source = typeof edge.source === "string" ? edge.source : "";
      const target = typeof edge.target === "string" ? edge.target : "";
      if (!source || !target || source === target || !ids.has(source) || !ids.has(target)) continue;
      if (edges.some((existing) => existing.source === source && existing.target === target)) continue;
      edges.push({ source, target });
    }
  }
  return { nodes, edges };
}

export function serializeDefinition(definition: DagDefinition): DagDefinition {
  return {
    nodes: definition.nodes.map((node) => ({
      id: node.id,
      operator: node.operator,
      pass_output_to_downstream: node.pass_output_to_downstream,
      config: compactConfig(node.operator, node.config),
      position: {
        x: Math.round(node.position.x),
        y: Math.round(node.position.y),
      },
    })),
    edges: definition.edges.map((edge) => ({ source: edge.source, target: edge.target })),
  };
}

export function definitionError(definition: DagDefinition): string | null {
  if (!definition.nodes.some((node) => node.operator !== START_OPERATOR)) {
    return "An empty graph cannot be published";
  }
  const ids = definition.nodes.map((node) => node.id);
  if (new Set(ids).size !== ids.length) return "Duplicate node ids";
  for (const node of definition.nodes) {
    const problem = configError(node);
    if (problem) return `${node.id}: ${problem}`;
  }
  const known = new Set(ids);
  for (const edge of definition.edges) {
    if (edge.source === edge.target) return "A node cannot connect to itself";
    if (!known.has(edge.source) || !known.has(edge.target)) return "An edge endpoint does not exist";
  }
  if (hasCycle(definition)) return "The graph has a cycle and cannot be published";
  return null;
}

export function wouldCycle(edges: DagEdge[], next: DagEdge): boolean {
  return hasCycle({
    nodes: [],
    edges: [...edges, next],
  });
}

function hasCycle(definition: DagDefinition): boolean {
  const nodes = new Set<string>();
  for (const edge of definition.edges) {
    nodes.add(edge.source);
    nodes.add(edge.target);
  }
  for (const node of definition.nodes) nodes.add(node.id);
  const outgoing = new Map<string, string[]>();
  for (const id of nodes) outgoing.set(id, []);
  const indegree = new Map<string, number>();
  for (const id of nodes) indegree.set(id, 0);
  for (const edge of definition.edges) {
    outgoing.get(edge.source)?.push(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }
  const queue = [...nodes].filter((id) => indegree.get(id) === 0);
  let seen = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    seen += 1;
    for (const target of outgoing.get(id) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) queue.push(target);
    }
  }
  return seen !== nodes.size;
}

function configError(node: DagNode): string | null {
  if (node.operator === START_OPERATOR) return null;
  const config = node.config;
  if (node.operator === "bash" && !config.command?.trim()) return "bash requires command";
  if (node.operator === "python" && !config.code?.trim()) return "python requires code";
  if (node.operator === "ssh") {
    if (!config.host?.trim()) return "ssh requires host";
    if (!config.command?.trim()) return "ssh requires command";
  }
  if (node.operator === "sql_execute") {
    if (!config.data_source?.trim()) return "sql_execute requires data_source";
    if (!config.sql?.trim()) return "sql_execute requires sql";
  }
  if (node.operator === "timedelta") {
    if (typeof config.seconds !== "number" || !Number.isFinite(config.seconds) || config.seconds < 0) {
      return "timedelta seconds must be a number greater than or equal to 0";
    }
  }
  if (
    config.timeout_seconds !== undefined &&
    (typeof config.timeout_seconds !== "number" ||
      !Number.isFinite(config.timeout_seconds) ||
      config.timeout_seconds <= 0)
  ) {
    return "timeout_seconds must be a number greater than 0";
  }
  return null;
}

function readPosition(raw: unknown, index: number): { x: number; y: number } {
  if (raw && typeof raw === "object") {
    const position = raw as { x?: unknown; y?: unknown };
    const x = typeof position.x === "number" ? position.x : 80;
    const y = typeof position.y === "number" ? position.y : 80 + index * 96;
    return { x, y };
  }
  return { x: 80 + (index % 4) * 220, y: 80 + Math.floor(index / 4) * 120 };
}

function readConfig(operator: OperatorName, raw: unknown): OperatorConfig {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const config: OperatorConfig = {};
  if (typeof source.command === "string") config.command = source.command;
  if (typeof source.code === "string") config.code = source.code;
  if (typeof source.cwd === "string") config.cwd = source.cwd;
  if (typeof source.sql === "string") config.sql = source.sql;
  if (typeof source.data_source === "string" || typeof source.data_source === "number") {
    config.data_source = String(source.data_source);
  }
  if (typeof source.host === "string" || typeof source.host === "number") {
    config.host = String(source.host);
  }
  if (typeof source.seconds === "number" && Number.isFinite(source.seconds)) config.seconds = source.seconds;
  if (typeof source.timeout_seconds === "number" && Number.isFinite(source.timeout_seconds)) {
    config.timeout_seconds = source.timeout_seconds;
  }
  if (source.env && typeof source.env === "object" && !Array.isArray(source.env)) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(source.env as Record<string, unknown>)) {
      if (typeof value === "string") env[key] = value;
    }
    if (Object.keys(env).length > 0) config.env = env;
  }
  return { ...defaultConfig(operator), ...config };
}

function compactConfig(operator: NodeOperator, config: OperatorConfig): OperatorConfig {
  if (operator === START_OPERATOR) return {};
  const next: OperatorConfig = {};
  if (operator === "bash" || operator === "ssh") next.command = config.command ?? "";
  if (operator === "python") next.code = config.code ?? "";
  if (operator === "ssh") next.host = config.host ?? "";
  if (operator === "sql_execute") {
    next.data_source = config.data_source ?? "";
    next.sql = config.sql ?? "";
  }
  if (operator === "timedelta") next.seconds = config.seconds ?? 0;
  if ((operator === "bash" || operator === "python") && config.cwd?.trim()) next.cwd = config.cwd.trim();
  if (config.timeout_seconds !== undefined && Number.isFinite(config.timeout_seconds)) {
    next.timeout_seconds = config.timeout_seconds;
  }
  if ((operator === "bash" || operator === "python") && config.env && Object.keys(config.env).length > 0) {
    next.env = config.env;
  }
  return next;
}

export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return env;
}

export function formatEnv(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}
