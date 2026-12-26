export type SourceField = "command" | "code" | "sql";

export type VariableScope = "task" | "team" | "global";

export type BuiltinMacro = {
  readonly name: string;
  readonly description: string;
  readonly sample: string;
};

export type XcomKeySuggestion = {
  readonly key: string;
  readonly description: string;
};

/**
 * Built-in Date & Run macros matching backend `run_macro_values` in
 * `backend/app/services/run_inputs.py` and `_MACRO_NAMES` in `xcom.py`.
 */
export const BUILTIN_MACROS: readonly BuiltinMacro[] = Object.freeze([
  Object.freeze({ name: "ds", description: "Logical date (YYYY-MM-DD)", sample: "2026-12-26" }),
  Object.freeze({ name: "ds_nodash", description: "Logical date without dashes", sample: "20261226" }),
  Object.freeze({ name: "yesterday_ds", description: "Previous day (YYYY-MM-DD)", sample: "2026-12-25" }),
  Object.freeze({ name: "tomorrow_ds", description: "Next day (YYYY-MM-DD)", sample: "2026-12-27" }),
  Object.freeze({ name: "ts_nodash", description: "Compact logical timestamp", sample: "20261226T000000" }),
  Object.freeze({ name: "run.id", description: "Current run ID", sample: "42" }),
  Object.freeze({ name: "run.dag_name", description: "Current task name", sample: "daily_sales" }),
  Object.freeze({ name: "yesterday_ds_nodash", description: "Previous day without dashes", sample: "20261225" }),
  Object.freeze({ name: "tomorrow_ds_nodash", description: "Next day without dashes", sample: "20261227" }),
  Object.freeze({ name: "ts", description: "Logical timestamp (ISO-8601)", sample: "2026-12-26T00:00:00+08:00" }),
  Object.freeze({ name: "run.dag_id", description: "Current task ID", sample: "7" }),
  Object.freeze({ name: "run.trigger_type", description: "How this run started", sample: "manual" }),
  Object.freeze({ name: "run.logical_date", description: "Logical date timestamp", sample: "2026-12-26T00:00:00+08:00" }),
  Object.freeze({ name: "run.timezone", description: "Macro evaluation timezone", sample: "Asia/Macau" }),
]);

const GENERIC_XCOM_KEYS: readonly XcomKeySuggestion[] = Object.freeze([
  Object.freeze({ key: "value", description: "Custom key printed via XCOM JSON" }),
]);

/**
 * Common XCom output keys verified against backend operator implementations in
 * `backend/app/services/operators/`.
 */
export const OPERATOR_XCOM_KEYS: Readonly<Record<string, readonly XcomKeySuggestion[]>> =
  Object.freeze({
    sql_export: Object.freeze([
      Object.freeze({ key: "output_path", description: "Exported file path in run folder" }),
      Object.freeze({ key: "row_count", description: "Number of exported rows" }),
      Object.freeze({ key: "format", description: "Export format (csv or xlsx)" }),
      Object.freeze({ key: "byte_size", description: "Output file size in bytes" }),
      Object.freeze({ key: "sheets", description: "Exported worksheet summary JSON (xlsx only)" }),
    ]),
    sql_execute: Object.freeze([
      Object.freeze({ key: "scalar", description: "First column value (fetch_mode=scalar)" }),
      Object.freeze({ key: "first_row", description: "First row JSON object (fetch_mode=first_row)" }),
    ]),
    sql_check: Object.freeze([
      Object.freeze({ key: "passed", description: "Check passed flag" }),
      Object.freeze({ key: "check_mode", description: "Configured check mode" }),
      Object.freeze({ key: "first_row", description: "First matched row as JSON" }),
    ]),
    sql_sensor: Object.freeze([
      Object.freeze({ key: "first_row", description: "First matched row as JSON" }),
      Object.freeze({ key: "success_condition", description: "Sensor condition that matched" }),
    ]),
    file_compress: Object.freeze([
      Object.freeze({ key: "output_path", description: "Archive or extracted output path" }),
      Object.freeze({ key: "file_count", description: "Number of files processed" }),
      Object.freeze({ key: "size_bytes", description: "Result size in bytes" }),
      Object.freeze({ key: "files", description: "Processed file list as JSON" }),
    ]),
    file_import: Object.freeze([
      Object.freeze({ key: "rows_imported", description: "Number of rows imported" }),
      Object.freeze({ key: "target_table", description: "Destination database table" }),
      Object.freeze({ key: "source_path", description: "Imported source file path" }),
    ]),
    http: Object.freeze([
      Object.freeze({ key: "output_path", description: "Saved response body file path" }),
      Object.freeze({ key: "status_code", description: "HTTP response status code" }),
      Object.freeze({ key: "headers", description: "Response headers as JSON" }),
    ]),
    http_sensor: Object.freeze([
      Object.freeze({ key: "status_code", description: "Matched HTTP status code" }),
      Object.freeze({ key: "body", description: "Matched response body preview" }),
      Object.freeze({ key: "matched", description: "Condition matched flag" }),
    ]),
    sftp: Object.freeze([
      Object.freeze({ key: "local_path", description: "Local file path in run folder" }),
      Object.freeze({ key: "remote_path", description: "Remote file path on server" }),
      Object.freeze({ key: "byte_size", description: "Transferred file size in bytes" }),
      Object.freeze({ key: "direction", description: "Transfer direction (put or get)" }),
    ]),
    sftp_sensor: Object.freeze([
      Object.freeze({ key: "matched_path", description: "Matched remote paths as JSON" }),
      Object.freeze({ key: "host", description: "SFTP host name" }),
    ]),
    trigger_task: Object.freeze([
      Object.freeze({ key: "child_run_id", description: "Triggered child run ID" }),
      Object.freeze({ key: "target_dag_id", description: "Target task ID" }),
      Object.freeze({ key: "child_status", description: "Child run status" }),
    ]),
    external_task_sensor: Object.freeze([
      Object.freeze({ key: "external_run_id", description: "Matched external run ID" }),
      Object.freeze({ key: "external_status", description: "Matched external status" }),
      Object.freeze({ key: "external_node_id", description: "Matched external node ID" }),
    ]),
    python_sensor: Object.freeze([
      Object.freeze({ key: "ready", description: "Sensor ready flag" }),
      Object.freeze({ key: "result_type", description: "Python return value type" }),
      Object.freeze({ key: "result", description: "Serialized poke result (if non-null)" }),
    ]),
  });

export function xcomKeysForOperator(operator: string | undefined): readonly XcomKeySuggestion[] {
  if (!operator) return GENERIC_XCOM_KEYS;
  return OPERATOR_XCOM_KEYS[operator] ?? GENERIC_XCOM_KEYS;
}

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
  | {
      readonly kind: "macro";
      readonly name: string;
      readonly description: string;
      readonly sample: string;
    }
  | {
      readonly kind: "input";
      readonly name: string;
      readonly inputType?: string;
    }
  | {
      readonly kind: "variable";
      readonly name: string;
      readonly scope?: VariableScope;
      readonly teamName?: string | null;
      readonly isSecret?: boolean;
      readonly description?: string;
    }
  | {
      readonly kind: "xcom";
      readonly nodeId: string;
      readonly displayName: string | null;
      readonly operator?: string;
      readonly suggestedKeys?: readonly XcomKeySuggestion[];
    };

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
      inputs?: readonly { name: string; type?: string }[];
    };
  }[];
  edges: readonly { source: string; target: string }[];
  variables: readonly { name: string; description?: string }[];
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

  for (const macro of BUILTIN_MACROS) {
    entries.push({
      kind: "macro",
      name: macro.name,
      description: macro.description,
      sample: macro.sample,
    });
  }

  const pushInput = (input: { name: string; type?: string }) => {
    if (!NAME.test(input.name) || inputNames.has(input.name)) return;
    inputNames.add(input.name);
    entries.push(
      input.type
        ? { kind: "input", name: input.name, inputType: input.type }
        : { kind: "input", name: input.name },
    );
  };

  if (selected.data.operator === "start") {
    for (const input of selected.data.inputs ?? []) pushInput(input);
  } else {
    const start = graph.nodes.find((node) => node.data.operator === "start");
    if (start) {
      for (const input of start.data.inputs ?? []) pushInput(input);
    }
    for (const input of selected.data.inputs ?? []) pushInput(input);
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
      ...(variable.description ? { description: variable.description } : {}),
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
      operator: parent.data.operator,
      suggestedKeys: xcomKeysForOperator(parent.data.operator),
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
