export type SourceField = "command" | "code" | "sql";

const placeholderCatalogBrand: unique symbol = Symbol("PlaceholderCatalog");

export type PlaceholderEntry =
  | { readonly kind: "input"; readonly name: string }
  | { readonly kind: "variable"; readonly name: string }
  | { readonly kind: "xcom"; readonly nodeId: string; readonly displayName: string | null };

export type PlaceholderCatalog = {
  readonly [placeholderCatalogBrand]: true;
  readonly entries: readonly PlaceholderEntry[];
};

// `value` is omitted so this function cannot copy a variable, a default, or a secret.
export type PlaceholderGraph = {
  nodeId: string;
  nodes: readonly {
    id: string;
    data: {
      operator: string;
      displayName?: string;
      inputs?: readonly { name: string }[];
    };
  }[];
  edges: readonly { source: string; target: string }[];
  variables: readonly { name: string }[];
};

const NAME_CLASS = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const NODE_ID_CLASS = String.raw`[A-Za-z0-9_-]+`;
const NAME = new RegExp(`^${NAME_CLASS}$`);
const NODE_ID = new RegExp(`^${NODE_ID_CLASS}$`);

export function buildPlaceholderCatalog(graph: PlaceholderGraph): PlaceholderCatalog {
  const selected = graph.nodes.find((node) => node.id === graph.nodeId);
  if (!selected) return seal([]);

  const entries: PlaceholderEntry[] = [];
  const inputNames = new Set<string>();
  const variableNames = new Set<string>();
  const parentIds = new Set<string>();

  const pushInput = (name: string) => {
    if (!NAME.test(name) || inputNames.has(name)) return;
    inputNames.add(name);
    entries.push({ kind: "input", name });
  };

  if (selected.data.operator === "start") {
    for (const input of selected.data.inputs ?? []) pushInput(input.name);
  } else {
    const start = graph.nodes.find((node) => node.data.operator === "start");
    if (start) {
      for (const input of start.data.inputs ?? []) pushInput(input.name);
    }
    for (const input of selected.data.inputs ?? []) pushInput(input.name);
  }

  for (const variable of graph.variables) {
    if (!NAME.test(variable.name) || variableNames.has(variable.name)) continue;
    variableNames.add(variable.name);
    entries.push({ kind: "variable", name: variable.name });
  }

  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    if (edge.target !== graph.nodeId || parentIds.has(edge.source)) continue;
    if (!NODE_ID.test(edge.source)) continue;
    const parent = nodesById.get(edge.source);
    if (!parent) continue;
    parentIds.add(edge.source);
    entries.push({
      kind: "xcom",
      nodeId: edge.source,
      displayName: blankToNull(parent.data.displayName),
    });
  }

  return seal(entries);
}

function blankToNull(value: string | undefined): string | null {
  if (value === undefined || value.trim() === "") return null;
  return value;
}

function seal(entries: PlaceholderEntry[]): PlaceholderCatalog {
  for (const entry of entries) Object.freeze(entry);
  return Object.freeze({
    [placeholderCatalogBrand]: true,
    entries: Object.freeze(entries),
  });
}
