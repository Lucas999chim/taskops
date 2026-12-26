export type SourceField = "command" | "code" | "sql";

export type VariableScope = "task" | "team" | "global";

export type CentralizedVariableLike = {
  readonly key: string;
  readonly team_id: number | null;
  readonly team_name: string | null;
  readonly is_secret: boolean;
  readonly description?: string;
};

export type ScopedVariableItem = {
  readonly name: string;
  readonly scope: VariableScope;
  readonly teamId: number | null;
  readonly teamName: string | null;
  readonly isSecret: boolean;
  readonly description: string;
};

const placeholderCatalogBrand: unique symbol = Symbol("PlaceholderCatalog");

export type PlaceholderEntry =
  | { readonly kind: "input"; readonly name: string }
  | {
      readonly kind: "variable";
      readonly name: string;
      readonly scope?: VariableScope;
      readonly teamName?: string | null;
      readonly isSecret?: boolean;
    }
  | { readonly kind: "xcom"; readonly nodeId: string; readonly displayName: string | null };

export type PlaceholderCatalog = {
  readonly [placeholderCatalogBrand]: true;
  readonly entries: readonly PlaceholderEntry[];
};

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
  centralizedVariables?: readonly CentralizedVariableLike[];
};

const NAME_CLASS = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const NODE_ID_CLASS = String.raw`[A-Za-z0-9_-]+`;
const NAME = new RegExp(`^${NAME_CLASS}$`);
const NODE_ID = new RegExp(`^${NODE_ID_CLASS}$`);

/**
 * Merge task-local, team-scoped, and global variables with backend precedence:
 * Task > Team (lowest team_id wins on conflict) > Global.
 * Never includes variable values.
 */
export function mergeScopedVariables(
  taskVariables: readonly { name: string; description?: string }[],
  centralizedVariables: readonly CentralizedVariableLike[] = [],
): ScopedVariableItem[] {
  const byName = new Map<string, ScopedVariableItem>();

  for (const variable of taskVariables) {
    const name = variable.name.trim();
    if (!NAME.test(name) || byName.has(name)) continue;
    byName.set(name, {
      name,
      scope: "task",
      teamId: null,
      teamName: null,
      isSecret: false,
      description: variable.description?.trim() ?? "",
    });
  }

  const teamRows = centralizedVariables
    .filter((row) => row.team_id !== null)
    .slice()
    .sort((a, b) => {
      const keyCmp = a.key.localeCompare(b.key);
      if (keyCmp !== 0) return keyCmp;
      return (a.team_id ?? 0) - (b.team_id ?? 0);
    });

  for (const row of teamRows) {
    const name = row.key.trim();
    if (!NAME.test(name) || byName.has(name)) continue;
    byName.set(name, {
      name,
      scope: "team",
      teamId: row.team_id,
      teamName: row.team_name?.trim() || (row.team_id !== null ? `Team #${row.team_id}` : null),
      isSecret: row.is_secret === true,
      description: row.description?.trim() ?? "",
    });
  }

  const globalRows = centralizedVariables
    .filter((row) => row.team_id === null)
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key));

  for (const row of globalRows) {
    const name = row.key.trim();
    if (!NAME.test(name) || byName.has(name)) continue;
    byName.set(name, {
      name,
      scope: "global",
      teamId: null,
      teamName: null,
      isSecret: row.is_secret === true,
      description: row.description?.trim() ?? "",
    });
  }

  return Array.from(byName.values());
}

export function variableScopeBadgeLabel(
  item: Pick<ScopedVariableItem, "scope" | "teamName">,
): string {
  switch (item.scope) {
    case "task":
      return "Task";
    case "team":
      return item.teamName ? `Team: ${item.teamName}` : "Team";
    case "global":
      return "Global";
  }
}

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

  const mergedVariables = mergeScopedVariables(
    graph.variables,
    graph.centralizedVariables ?? [],
  );
  for (const variable of mergedVariables) {
    if (variableNames.has(variable.name)) continue;
    variableNames.add(variable.name);
    entries.push({
      kind: "variable",
      name: variable.name,
      scope: variable.scope,
      teamName: variable.teamName,
      isSecret: variable.isSecret,
    });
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
