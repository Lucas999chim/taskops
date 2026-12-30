import {
  readInputFields,
  readVariables,
  writeInputFields,
  writeVariables,
  type InputField,
  type TaskVariable,
} from "@/lib/runInputs";
import { readTriggerRule, type TriggerRule } from "@/lib/triggerRule";
import {
  legacyBranchDefinitionError,
  legacyConfigError,
} from "@/lib/nodeValidation";

export {
  definitionValidationIssues,
  nodeValidationIssues,
  type NodeValidationIssue,
} from "@/lib/nodeValidation";

export const OPERATORS = [
  "bash",
  "python",
  "python_branch",
  "python_sensor",
  "ssh",
  "sql_execute",
  "sql_check",
  "sql_branch",
  "timedelta",
  "branch",
  "short_circuit",
  "empty",
  "sql_export",
  "file_import",
  "file_compress",
  "http",
  "http_sensor",
  "sftp",
  "sftp_sensor",
  "sql_sensor",
  "external_task_sensor",
  "send_email",
  "trigger_task",
] as const;

export const BRANCH_OPS = ["==", "!=", ">", ">=", "<", "<="] as const;

export type BranchOp = (typeof BRANCH_OPS)[number];

export const RIGHT_KINDS = ["number", "string", "bool"] as const;
export type RightKind = (typeof RIGHT_KINDS)[number];

export const EXPORT_FORMATS = ["csv", "xlsx"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const CSV_ENCODINGS = ["utf-8-sig", "utf-8"] as const;
export type CsvEncoding = (typeof CSV_ENCODINGS)[number];

export const FILE_IMPORT_FORMATS = ["auto", "csv", "xlsx"] as const;
export type FileImportFormat = (typeof FILE_IMPORT_FORMATS)[number];

export const FILE_IMPORT_WRITE_MODES = ["append", "truncate_insert"] as const;
export type FileImportWriteMode = (typeof FILE_IMPORT_WRITE_MODES)[number];

export const FILE_COMPRESS_ACTIONS = ["compress", "extract"] as const;
export type FileCompressAction = (typeof FILE_COMPRESS_ACTIONS)[number];

export const FILE_COMPRESS_FORMATS = ["zip", "gzip"] as const;
export type FileCompressFormat = (typeof FILE_COMPRESS_FORMATS)[number];

export const BODY_SOURCES = ["text", "file"] as const;
export type BodySource = (typeof BODY_SOURCES)[number];

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export const HTTP_SENSOR_METHODS = ["GET", "HEAD", "POST"] as const;
export type HttpSensorMethod = (typeof HTTP_SENSOR_METHODS)[number];

export const HTTP_SENSOR_CHECK_MODES = [
  "status_only",
  "json_path_equals",
  "regex",
] as const;
export type HttpSensorCheckMode = (typeof HTTP_SENSOR_CHECK_MODES)[number];

export const SFTP_DIRECTIONS = ["put", "get"] as const;
export type SftpDirection = (typeof SFTP_DIRECTIONS)[number];

export const PYTHON_MODES = ["inline", "file"] as const;
export type PythonMode = (typeof PYTHON_MODES)[number];

export const WAIT_MODES = ["duration", "relative_schedule", "target_time"] as const;
export type WaitMode = (typeof WAIT_MODES)[number];

export const SHORT_CIRCUIT_MODES = ["xcom", "template", "sql"] as const;
export type ShortCircuitMode = (typeof SHORT_CIRCUIT_MODES)[number];

export const SHORT_CIRCUIT_XCOM_COMPARATORS = [
  "truthy",
  "equals",
  "not_equals",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
] as const;
export type ShortCircuitXcomComparator = (typeof SHORT_CIRCUIT_XCOM_COMPARATORS)[number];

export const SHORT_CIRCUIT_TEMPLATE_COMPARATORS = [
  "truthy",
  "equals",
  "not_equals",
  "non_empty",
] as const;
export type ShortCircuitTemplateComparator =
  (typeof SHORT_CIRCUIT_TEMPLATE_COMPARATORS)[number];

export const SHORT_CIRCUIT_COMPARATORS = [
  "truthy",
  "equals",
  "not_equals",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "non_empty",
] as const;
export type ShortCircuitComparator = (typeof SHORT_CIRCUIT_COMPARATORS)[number];

export const SQL_BRANCH_MODES = ["boolean", "node_id"] as const;
export type SqlBranchMode = (typeof SQL_BRANCH_MODES)[number];

export const SQL_CHECK_MODES = ["truthy", "row_exists"] as const;
export type SqlCheckMode = (typeof SQL_CHECK_MODES)[number];

export const SQL_FETCH_MODES = ["none", "scalar", "first_row"] as const;
export type SqlFetchMode = (typeof SQL_FETCH_MODES)[number];

export const SQL_SENSOR_CONDITIONS = ["truthy", "row_exists"] as const;
export type SqlSensorCondition = (typeof SQL_SENSOR_CONDITIONS)[number];

export const EXTERNAL_MATCH_MODES = [
  "aligned_schedule",
  "latest_within_window",
  "exact_run_id",
] as const;
export type ExternalMatchMode = (typeof EXTERNAL_MATCH_MODES)[number];

export const EXTERNAL_SENSOR_STATES = [
  "queued",
  "running",
  "rescheduled",
  "success",
  "failed",
  "cancelled",
] as const;
export type ExternalSensorState = (typeof EXTERNAL_SENSOR_STATES)[number];

export const TRIGGER_ON_CONFLICTS = ["fail", "wait"] as const;
export type TriggerOnConflict = (typeof TRIGGER_ON_CONFLICTS)[number];
export type HeaderPair = { name: string; value: string };
export type SheetDraft = { name: string; sql: string };

export const START_OPERATOR = "start";
export const MAX_WAIT_SECONDS = 31_536_000;
export const MAX_SENSOR_POKE_SECONDS = 86_400;
export const MIN_HTTP_SENSOR_POKE_SECONDS = 5;
export const MAX_HTTP_SENSOR_POKE_SECONDS = 3_600;
export const DEFAULT_HTTP_SENSOR_POKE_SECONDS = 30;
export const DEFAULT_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS = 15;
export const MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS = 60;
export const MAX_HTTP_SENSOR_PATTERN_LENGTH = 512;
export const MIN_TRIGGER_POKE_SECONDS = 5;
export const MAX_TRIGGER_POKE_SECONDS = 3_600;
export const MAX_TIMEOUT_SECONDS = 86_400;
export const MAX_RETRY_DELAY_SECONDS = 86_400;

// Plain decimal text only; Number() would also read "0x10", "0b10" and
// "0o10" as 16, 2 and 8, which a legacy timeout must not silently become.
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export type OperatorName = (typeof OPERATORS)[number];

export type NodeOperator = OperatorName | typeof START_OPERATOR;

/**
 * Timeout in seconds.
 * An explicit null means no deadline, even when the backend sets a default.
 * A legacy draft may store a decimal string, or any invalid raw value (for
 * example an object, an array or a bad string) that the inspector must keep
 * visible and validation must refuse instead of dropping.
 */
export type TimeoutSeconds =
  | number
  | string
  | boolean
  | null
  | readonly unknown[]
  | Record<string, unknown>;

export type OperatorConfig = {
  /** Custom plugin parameters, keyed by the manifest param name. */
  [key: string]: unknown;
  command?: string;
  code?: string;
  /** Python/SQL branch selection, Short Circuit condition mode, or the Wait mode. */
  mode?: PythonMode | SqlBranchMode | WaitMode | ShortCircuitMode;
  /** SQL check: first-row truthiness or row existence. */
  check_mode?: SqlCheckMode;
  /** SQL execute: optional result value published as XCom. */
  fetch_mode?: SqlFetchMode;
  allow_multi_statement?: boolean;
  autocommit?: boolean;
  /** Script file path relative to PYTHON_SCRIPTS_DIR, e.g. etl/daily.py. */
  script?: string;
  /** Script file CLI arguments. Each item supports {{ var }}, {{ input }}, {{ xcom }}. */
  args?: string[];
  keep_working_directory?: boolean;
  sql?: string;
  data_source?: string;
  host?: string;
  seconds?: number;
  /** Wait: seconds after run.scheduled_for (or created_at for a manual run). */
  offset_seconds?: number;
  /** Wait: ISO-8601 datetime or a template string. */
  target_time?: string;
  /** Wait: IANA zone for a target_time without an offset. */
  timezone?: string;
  timeout_seconds?: TimeoutSeconds;
  /** Automatic retries after a transient failure, 0-5. */
  max_retries?: number;
  /** Seconds to wait before a retry, 0-86400. 0 retries immediately. */
  retry_delay_seconds?: number;
  /** Double the retry wait after each failed attempt. */
  retry_exponential_backoff?: boolean;
  env?: Record<string, string>;
  left_node?: string;
  left_field?: string;
  op?: BranchOp;
  right?: string | number | boolean;
  right_kind?: RightKind;
  /** Short Circuit: upstream node id, XCom key, comparator, template and target value. */
  upstream_node_id?: string;
  key?: string;
  comparator?: ShortCircuitComparator;
  template?: string;
  value?: string;
  format?: ExportFormat | FileCompressFormat;
  encoding?: CsvEncoding | string;
  filename?: string;
  filename_prefix?: string;
  allow_download?: boolean;
  sheets?: SheetDraft[];
  /** File Import: CSV/XLSX source, target table, and batch controls. */
  source_path?: string;
  file_format?: FileImportFormat;
  sheet_name?: string;
  delimiter?: string;
  target_table?: string;
  write_mode?: FileImportWriteMode;
  column_mapping?: string | Record<string, string>;
  batch_size?: number;
  max_rows?: number;
  /** File Compress: action, archive format, source paths, output path, overwrite. */
  action?: FileCompressAction;
  source_paths?: string;
  output_path?: string;
  overwrite?: boolean;
  http_connection?: string;
  /** HTTP Request verb, or the narrower GET/HEAD/POST set for HTTP Sensor. */
  method?: HttpMethod | HttpSensorMethod;
  path?: string;
  headers?: HeaderPair[] | string | Record<string, string>;
  body_source?: BodySource;
  body?: string;
  body_file?: string;
  expected_status?: string;
  /** HTTP sensor: status code, JSON field equality, or regex on the body. */
  response_check_mode?: HttpSensorCheckMode;
  json_path?: string;
  expected_value?: unknown;
  pattern?: string;
  request_timeout_seconds?: number;
  direction?: SftpDirection;
  local_path?: string;
  remote_path?: string;
  match_pattern?: string;
  poke_interval_seconds?: number;
  soft_fail?: boolean;
  require_stable?: boolean;
  /** SQL sensor: truthy first column or any row. */
  success_condition?: SqlSensorCondition;
  fail_on_empty?: boolean;
  /** External task sensor. */
  external_dag_id?: string;
  external_node_id?: string;
  match_mode?: ExternalMatchMode;
  tolerance_seconds?: number;
  window_seconds?: number;
  external_run_id?: string;
  allowed_states?: ExternalSensorState[];
  failed_states?: ExternalSensorState[];
  /** Trigger Task: downstream target task id, inputs, wait/conflict options. */
  target_dag_id?: string;
  inputs?: string | Record<string, unknown>;
  wait_for_completion?: boolean;
  on_conflict?: TriggerOnConflict;
  propagate_failure?: boolean;
  smtp_connection?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body_html?: string;
  attachments?: string;
};

export type DagNode = {
  id: string;
  /**
   * A built-in operator id or a custom plugin id. Unknown ids are kept so a
   * saved graph still renders (as unavailable) after its plugin is removed.
   */
  operator: string;
  /** Required canvas label. Edges and XCom keep using `id`. */
  display_name?: string;
  /** Optional note shown on the run hover card. */
  description?: string;
  /** Airflow-style rule. Omitted means all_success. */
  trigger_rule?: TriggerRule;
  pass_output_to_downstream: boolean;
  config: OperatorConfig;
  inputs: InputField[];
  position: { x: number; y: number };
};

export type DagEdge = { source: string; target: string; label?: "true" | "false" };

export type DagDefinition = {
  nodes: DagNode[];
  edges: DagEdge[];
  variables: TaskVariable[];
};

export function isOperator(value: string): value is OperatorName {
  return (OPERATORS as readonly string[]).includes(value);
}

const SHORT_CIRCUIT_EXECUTABLE_KEYS = [
  "timeout_seconds",
  "max_retries",
  "retry_delay_seconds",
  "retry_exponential_backoff",
] as const;

/**
 * Build the config for a Short Circuit mode change. Leaving SQL mode for an
 * inline mode drops the executable-only run limits that are hidden there, so
 * they cannot trigger a control-node validation error on Publish.
 */
export function shortCircuitModeConfig(
  config: OperatorConfig,
  mode: ShortCircuitMode,
): OperatorConfig {
  const next: OperatorConfig = { ...config, mode };
  if (config.mode === "sql" && mode !== "sql") {
    for (const key of SHORT_CIRCUIT_EXECUTABLE_KEYS) delete next[key];
  }
  return next;
}

export function operatorLabel(operator: string): string {
  switch (operator as NodeOperator) {
    case "start":
      return "Start";
    case "bash":
      return "Bash";
    case "python":
      return "Python";
    case "python_branch":
      return "Python Branch";
    case "python_sensor":
      return "Python Sensor";
    case "ssh":
      return "SSH Command";
    case "sql_execute":
      return "SQL Execute";
    case "sql_check":
      return "SQL Check";
    case "sql_branch":
      return "SQL Branch";
    case "timedelta":
      return "Wait";
    case "branch":
      return "Branch";
    case "short_circuit":
      return "Short Circuit";
    case "empty":
      return "Empty";
    case "sql_export":
      return "SQL Export";
    case "file_import":
      return "File Import";
    case "file_compress":
      return "File Compress";
    case "http":
      return "HTTP Request";
    case "http_sensor":
      return "HTTP Sensor";
    case "sftp":
      return "SFTP Transfer";
    case "sftp_sensor":
      return "SFTP Sensor";
    case "sql_sensor":
      return "SQL Sensor";
    case "external_task_sensor":
      return "External Task Sensor";
    case "send_email":
      return "Send Email";
    case "trigger_task":
      return "Trigger Task";
    default:
      return operator.trim() || "Operator";
  }
}

export function defaultConfig(operator: string): OperatorConfig {
  switch (operator as OperatorName) {
    case "bash":
      return { command: "" };
    case "python":
      return { mode: "inline", code: "" };
    case "python_branch":
      return { mode: "inline", code: "" };
    case "python_sensor":
      return { code: "", poke_interval_seconds: 30, soft_fail: false };
    case "ssh":
      return { host: "", command: "" };
    case "sql_execute":
      return {
        data_source: "",
        sql: "",
        fetch_mode: "none",
        allow_multi_statement: false,
        autocommit: false,
      };
    case "sql_check":
      return { data_source: "", sql: "", check_mode: "truthy" };
    case "sql_branch":
      return { data_source: "", sql: "", mode: "boolean" };
    case "timedelta":
      return { seconds: 1 };
    case "branch":
      return { left_node: "", left_field: "", op: "==", right: "", right_kind: "string" };
    case "short_circuit":
      return {
        mode: "xcom",
        upstream_node_id: "",
        key: "",
        comparator: "truthy",
        template: "",
        value: "",
        data_source: "",
        sql: "",
        check_mode: "truthy",
      };
    case "empty":
      return {};
    case "sql_export":
      return { data_source: "", format: "csv", sql: "", encoding: "utf-8-sig", allow_download: true };
    case "file_import":
      return {
        data_source: "",
        source_path: "",
        file_format: "auto",
        delimiter: ",",
        encoding: "utf-8",
        target_table: "",
        write_mode: "append",
        batch_size: 1000,
        max_rows: 100000,
      };
    case "file_compress":
      return {
        action: "compress",
        format: "zip",
        source_paths: "",
        output_path: "",
        overwrite: true,
        allow_download: true,
      };
    case "http":
      return {
        http_connection: "",
        method: "GET",
        path: "",
        headers: [],
        body_source: "text",
        body: "",
        expected_status: "2xx",
        allow_download: true,
      };
    case "http_sensor":
      return {
        http_connection: "",
        method: "GET",
        path: "",
        body: "",
        expected_status: "200",
        response_check_mode: "status_only",
        json_path: "",
        expected_value: "",
        pattern: "",
        poke_interval_seconds: DEFAULT_HTTP_SENSOR_POKE_SECONDS,
        request_timeout_seconds: DEFAULT_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS,
      };
    case "sftp":
      return { host: "", direction: "put", local_path: "", remote_path: "", allow_download: true };
    case "sftp_sensor":
      return { host: "", remote_path: "", match_pattern: "" };
    case "sql_sensor":
      return {
        data_source: "",
        sql: "",
        poke_interval_seconds: 30,
        success_condition: "truthy",
        fail_on_empty: false,
        soft_fail: false,
      };
    case "external_task_sensor":
      return {
        external_dag_id: "",
        external_node_id: "",
        match_mode: "aligned_schedule",
        offset_seconds: 0,
        tolerance_seconds: 300,
        window_seconds: 86400,
        allowed_states: ["success"],
        failed_states: ["failed", "cancelled"],
        poke_interval_seconds: 30,
        soft_fail: false,
      };
    case "trigger_task":
      return {
        target_dag_id: "",
        wait_for_completion: true,
        poke_interval_seconds: 15,
        on_conflict: "fail",
        propagate_failure: true,
      };
    case "send_email":
      return {
        smtp_connection: "",
        to: "",
        cc: "",
        bcc: "",
        subject: "",
        body_html: "",
        attachments: "",
      };
    default:
      return {};
  }
}

export function parseDefinition(raw: unknown): DagDefinition {
  if (!raw || typeof raw !== "object") return { nodes: [], edges: [], variables: [] };
  const record = raw as { nodes?: unknown; edges?: unknown; variables?: unknown };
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
          ...displayNameField(node.display_name),
          ...descriptionField(node.description),
          ...triggerRuleField(node.trigger_rule),
          pass_output_to_downstream: false,
          config: {},
          inputs: readInputFields(node.inputs),
          position: readPosition(node.position, index),
        });
        return;
      }
      // Keep custom plugin ids and ids whose plugin has since been removed so
      // the canvas can show them as unavailable instead of dropping the node.
      if (operator === "" || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(operator)) return;
      seen.add(id);
      const position = readPosition(node.position, index);
      nodes.push({
        id,
        operator,
        ...displayNameField(node.display_name),
        ...descriptionField(node.description),
        ...triggerRuleField(node.trigger_rule),
        pass_output_to_downstream: node.pass_output_to_downstream === true,
        config: readConfig(operator, node.config),
        inputs: readInputFields(node.inputs),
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
      const label = edge.label === "true" || edge.label === "false" ? edge.label : undefined;
      edges.push(label ? { source, target, label } : { source, target });
    }
  }
  return { nodes, edges, variables: readVariables(record.variables) };
}

export function serializeDefinition(definition: DagDefinition): DagDefinition {
  const storedVariables = writeVariables(definition.variables);
  return {
    nodes: definition.nodes.map((node) => {
      const inputs = writeInputFields(node.inputs);
      return {
        id: node.id,
        operator: node.operator,
        ...displayNameField(node.display_name),
        ...descriptionField(node.description),
        ...triggerRuleField(node.trigger_rule),
        pass_output_to_downstream: node.pass_output_to_downstream,
        config: compactConfig(node.operator, node.config),
        ...(inputs ? { inputs } : {}),
        position: {
          x: Math.round(node.position.x),
          y: Math.round(node.position.y),
        },
      };
    }),
    edges: definition.edges.map((edge) => {
      const next: DagEdge = { source: edge.source, target: edge.target };
      if (edge.label === "true" || edge.label === "false") next.label = edge.label;
      return next;
    }),
    ...(storedVariables ? { variables: storedVariables } : {}),
  } as DagDefinition;
}

export function definitionError(definition: DagDefinition): string | null {
  if (definition.nodes.length === 0) {
    return "An empty graph cannot be published";
  }
  const ids = definition.nodes.map((node) => node.id);
  if (new Set(ids).size !== ids.length) return "Duplicate node ids";
  for (const node of definition.nodes) {
    if (!node.display_name?.trim()) return `${node.id}: display name is required`;
    const problem = configError(node);
    if (problem) return `${node.id}: ${problem}`;
  }
  const known = new Set(ids);
  for (const edge of definition.edges) {
    if (edge.source === edge.target) return "A node cannot connect to itself";
    if (!known.has(edge.source) || !known.has(edge.target)) return "An edge endpoint does not exist";
  }
  if (hasCycle(definition)) return "The graph has a cycle and cannot be published";
  return branchDefinitionError(definition);
}

export function wouldCycle(edges: DagEdge[], next: DagEdge): boolean {
  return hasCycle({
    nodes: [],
    edges: [...edges, next],
    variables: [],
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

const MAILBOX = /^[^@\s]+@[^@\s]+$/;

export function parseAddressList(value: string): string[] | null {
  const found: string[] = [];
  for (const token of value.split(/[,;\n]/)) {
    const text = token.trim();
    if (text === "") continue;
    let mailbox = text;
    if (text.includes("<") || text.includes(">")) {
      const start = text.indexOf("<");
      const end = text.indexOf(">", start + 1);
      if (start < 0 || end < 0) return null;
      mailbox = text.slice(start + 1, end).trim();
    }
    if (!MAILBOX.test(mailbox)) return null;
    found.push(mailbox);
  }
  return found;
}

function configError(node: DagNode): string | null {
  return legacyConfigError(node);
}

export function timeoutSecondsError(value: unknown): string | null {
  // Absent means "no per-node override". An explicit null, a blank string, and
  // zero mean "no deadline" and override the environment default. Only real
  // invalid values (objects, arrays, bools, bad strings, negative or
  // non-finite numbers, and values over the maximum) are refused.
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_TIMEOUT_SECONDS
  ) {
    return `timeout_seconds must be a finite number between 0 and ${MAX_TIMEOUT_SECONDS}`;
  }
  return null;
}

/**
 * Hint shown under the timeout input. Omitted means the workspace default
 * applies; explicit null means no deadline. Keeping the two distinct stops the
 * old "Leave empty for no limit" copy from hiding a positive default timeout.
 */
export function timeoutSecondsHint(value: unknown): string {
  if (value === undefined) {
    return "Empty uses the workspace default timeout. Enter seconds to override, or click Clear to set no deadline.";
  }
  if (value === null) {
    return `No deadline. This overrides the workspace default timeout. Enter seconds to set a limit. Maximum ${MAX_TIMEOUT_SECONDS} seconds (24 hours).`;
  }
  return `Maximum ${MAX_TIMEOUT_SECONDS} seconds (24 hours). Leave empty or click Clear for no deadline.`;
}

/**
 * Text shown in the timeout input for a stored value.
 * A legacy invalid string stays visible so the operator can see and fix it;
 * a native number input would silently render it blank.
 */
export function timeoutFieldText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "string") return value.trim() === "" ? "" : value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * One decimal-input rule for the timeout field.
 * Only blank (no limit) or plain decimal text is accepted; ``0x10``, ``0b10``,
 * ``0o10``, ``abc``, ``Infinity`` and out-of-range numbers keep the raw string
 * so the field can show an error and Publish keeps refusing it.
 */
export function timeoutInputValue(text: string): {
  value: number | string | null | undefined;
  error: string | null;
} {
  const trimmed = text.trim();
  // Clearing the field commits an explicit null, not a dropped key: the node
  // must keep no deadline even when NODE_DEFAULT_TIMEOUT_SECONDS is positive.
  if (trimmed === "") return { value: null, error: null };
  if (!DECIMAL_NUMBER.test(trimmed)) {
    return { value: text, error: timeoutSecondsError(text) };
  }
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    parsed < 0 ||
    parsed > MAX_TIMEOUT_SECONDS
  ) {
    return { value: text, error: timeoutSecondsError(text) };
  }
  return { value: parsed, error: null };
}

/**
 * The timeout-only part of ``definitionError``, so Save draft can refuse a
 * value it cannot store without blocking other incomplete drafts.
 */
export function timeoutDefinitionError(definition: DagDefinition): string | null {
  for (const node of definition.nodes) {
    const problem = timeoutSecondsError(node.config.timeout_seconds);
    if (problem) return `${node.id}: ${problem}`;
  }
  return null;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Environment-variable key validation matching backend process_group.py so
 * Save draft refuses invalid env keys before hitting the API.
 */
export function envDefinitionError(definition: DagDefinition): string | null {
  for (const node of definition.nodes) {
    const env = node.config.env;
    if (!env || typeof env !== "object" || Array.isArray(env)) continue;
    for (const key of Object.keys(env)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        return `${node.id}: env key '${key}' must match [A-Za-z_][A-Za-z0-9_]*`;
      }
    }
  }
  return null;
}

/**
 * Retry-delay settings are for executable nodes only. Save draft uses this
 * check so an invalid value is refused before it reaches the API.
 */
export function retryDefinitionError(definition: DagDefinition): string | null {
  for (const node of definition.nodes) {
    const config = node.config;
    const hasDelay = Object.prototype.hasOwnProperty.call(config, "retry_delay_seconds");
    const hasBackoff = Object.prototype.hasOwnProperty.call(
      config,
      "retry_exponential_backoff",
    );
    if (!hasDelay && !hasBackoff) continue;
    const control =
      node.operator === "start" ||
      node.operator === "branch" ||
      node.operator === "empty" ||
      (node.operator === "short_circuit" && node.config.mode !== "sql");
    if (control) {
      if (hasDelay) return `${node.id}: control nodes do not support retry_delay_seconds`;
      return `${node.id}: control nodes do not support retry_exponential_backoff`;
    }
    if (hasDelay) {
      const delay = config.retry_delay_seconds;
      if (
        typeof delay !== "number" ||
        !Number.isInteger(delay) ||
        delay < 0 ||
        delay > MAX_RETRY_DELAY_SECONDS
      ) {
        return `${node.id}: retry_delay_seconds must be an integer between 0 and ${MAX_RETRY_DELAY_SECONDS}`;
      }
    }
    if (hasBackoff && typeof config.retry_exponential_backoff !== "boolean") {
      return `${node.id}: retry_exponential_backoff must be true or false`;
    }
  }
  return null;
}

function displayNameField(value: unknown): { display_name: string } | Record<string, never> {
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  return { display_name: trimmed };
}

function descriptionField(value: unknown): { description: string } | Record<string, never> {
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  return { description: trimmed };
}

function triggerRuleField(value: unknown): { trigger_rule: TriggerRule } | Record<string, never> {
  const rule = readTriggerRule(value);
  return rule ? { trigger_rule: rule } : {};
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

function readSheets(raw: unknown): SheetDraft[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item) => {
    if (!item || typeof item !== "object") return { name: "", sql: "" };
    const row = item as Record<string, unknown>;
    return {
      name: typeof row.name === "string" ? row.name : "",
      sql: typeof row.sql === "string" ? row.sql : "",
    };
  });
}

const SENSOR_STATES: readonly ExternalSensorState[] = [
  "queued",
  "running",
  "rescheduled",
  "success",
  "failed",
  "cancelled",
];

function readSensorStates(raw: unknown): ExternalSensorState[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const states = raw.filter((item): item is ExternalSensorState =>
    SENSOR_STATES.includes(item as ExternalSensorState),
  );
  return states;
}

function readHeaders(raw: unknown): HeaderPair[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item) => {
    if (!item || typeof item !== "object") return { name: "", value: "" };
    const row = item as Record<string, unknown>;
    return {
      name: typeof row.name === "string" ? row.name : "",
      value: typeof row.value === "string" ? row.value : "",
    };
  });
}

function readMethod(value: unknown): HttpMethod | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.toUpperCase()) {
    case "GET":
    case "POST":
    case "PUT":
    case "PATCH":
    case "DELETE":
      return value.toUpperCase() as HttpMethod;
    default:
      return undefined;
  }
}

function decimalTimeout(value: string): number | null {
  if (!DECIMAL_NUMBER.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function readConfig(operator: string, raw: unknown): OperatorConfig {
  if (!isOperator(operator)) return readGenericConfig(raw);
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const config: OperatorConfig = {};
  if (typeof source.command === "string") config.command = source.command;
  if (typeof source.code === "string") config.code = source.code;
  if (operator === "short_circuit") {
    if (source.mode === "xcom" || source.mode === "template" || source.mode === "sql") {
      config.mode = source.mode;
    }
  } else if (operator === "sql_branch") {
    if (source.mode === "boolean" || source.mode === "node_id") config.mode = source.mode;
  } else if (operator === "timedelta") {
    if (
      source.mode === "duration" ||
      source.mode === "relative_schedule" ||
      source.mode === "target_time"
    ) {
      config.mode = source.mode;
    }
  } else if (source.mode === "inline" || source.mode === "file") {
    config.mode = source.mode;
  }
  if (
    source.check_mode === "truthy" ||
    source.check_mode === "row_exists"
  ) {
    config.check_mode = source.check_mode;
  }
  if (
    source.fetch_mode === "none" ||
    source.fetch_mode === "scalar" ||
    source.fetch_mode === "first_row"
  ) {
    config.fetch_mode = source.fetch_mode;
  }
  if (source.allow_multi_statement === true) config.allow_multi_statement = true;
  if (source.autocommit === true) config.autocommit = true;
  if (typeof source.script === "string") config.script = source.script;
  if (Array.isArray(source.args)) {
    const args = source.args.filter((item): item is string => typeof item === "string");
    if (args.length > 0) config.args = args;
  }
  if (source.keep_working_directory === true) config.keep_working_directory = true;
  if (typeof source.sql === "string") config.sql = source.sql;
  if (typeof source.data_source === "string" || typeof source.data_source === "number") {
    config.data_source = String(source.data_source);
  }
  if (typeof source.host === "string" || typeof source.host === "number") {
    config.host = String(source.host);
  }
  if (typeof source.seconds === "number" && Number.isFinite(source.seconds)) config.seconds = source.seconds;
  if (
    typeof source.offset_seconds === "number" &&
    Number.isFinite(source.offset_seconds)
  ) {
    config.offset_seconds = source.offset_seconds;
  }
  if (typeof source.target_time === "string") config.target_time = source.target_time;
  if (typeof source.timezone === "string") config.timezone = source.timezone;
  if (typeof source.soft_fail === "boolean") config.soft_fail = source.soft_fail;
  if (typeof source.require_stable === "boolean") config.require_stable = source.require_stable;
  if (
    typeof source.poke_interval_seconds === "number" &&
    Number.isFinite(source.poke_interval_seconds)
  ) {
    config.poke_interval_seconds = source.poke_interval_seconds;
  }
  if (typeof source.left_node === "string") config.left_node = source.left_node;
  if (typeof source.left_field === "string") config.left_field = source.left_field;
  if (typeof source.upstream_node_id === "string" || typeof source.upstream_node_id === "number") {
    config.upstream_node_id = String(source.upstream_node_id);
  }
  if (typeof source.key === "string") config.key = source.key;
  if (isShortCircuitComparator(source.comparator)) config.comparator = source.comparator;
  if (typeof source.template === "string") config.template = source.template;
  if (typeof source.value === "string") config.value = source.value;
  if (isBranchOp(source.op)) config.op = source.op;
  if (source.right_kind === "number" || source.right_kind === "string" || source.right_kind === "bool") {
    config.right_kind = source.right_kind;
  }
  if (typeof source.right === "string" || typeof source.right === "boolean") config.right = source.right;
  if (typeof source.right === "number" && Number.isFinite(source.right)) config.right = source.right;
  if ("timeout_seconds" in source && source.timeout_seconds !== undefined) {
    // An explicit null means no deadline. A blank legacy string is a cleared
    // field, so keep it as that explicit null instead of dropping the key and
    // silently falling back to the environment default. A legacy finite
    // number stored as text ("30") is normalized; every other raw value
    // (object, array, bool, bad string, ...) stays visible so definitionError
    // or Save draft refuses it.
    const raw = source.timeout_seconds;
    if (raw === null) {
      config.timeout_seconds = null;
    } else if (typeof raw === "string") {
      const text = raw.trim();
      if (text === "") {
        config.timeout_seconds = null;
      } else {
        const parsed = decimalTimeout(text);
        config.timeout_seconds = parsed === null ? raw : parsed;
      }
    } else {
      config.timeout_seconds = raw as TimeoutSeconds;
    }
  }
  if (typeof source.max_retries === "number" && Number.isFinite(source.max_retries)) {
    config.max_retries = source.max_retries;
  }
  if ("retry_delay_seconds" in source && source.retry_delay_seconds !== undefined) {
    // Keep invalid raw values visible so Save draft and Publish refuse them
    // instead of silently dropping the key and reporting a false success.
    config.retry_delay_seconds = source.retry_delay_seconds as number;
  }
  if (
    "retry_exponential_backoff" in source &&
    source.retry_exponential_backoff !== undefined
  ) {
    config.retry_exponential_backoff = source.retry_exponential_backoff as boolean;
  }
  if (
    operator !== "file_compress" &&
    (source.format === "csv" || source.format === "xlsx")
  ) {
    config.format = source.format;
  }
  if (operator === "file_import" && typeof source.encoding === "string") {
    config.encoding = source.encoding;
  } else if (source.encoding === "utf-8-sig" || source.encoding === "utf-8") {
    config.encoding = source.encoding;
  }
  if (typeof source.filename === "string") config.filename = source.filename;
  if (typeof source.filename_prefix === "string") config.filename_prefix = source.filename_prefix;
  if (
    (operator === "sql_export" ||
      operator === "file_compress" ||
      operator === "http" ||
      operator === "sftp") &&
    typeof source.allow_download === "boolean"
  ) {
    config.allow_download = source.allow_download;
  }
  const sheets = readSheets(source.sheets);
  if (sheets) config.sheets = sheets;
  if (operator === "file_import") {
    if (typeof source.source_path === "string") config.source_path = source.source_path;
    if (
      source.file_format === "auto" ||
      source.file_format === "csv" ||
      source.file_format === "xlsx"
    ) {
      config.file_format = source.file_format;
    }
    if (typeof source.sheet_name === "string") config.sheet_name = source.sheet_name;
    if (typeof source.delimiter === "string") config.delimiter = source.delimiter;
    if (typeof source.target_table === "string") config.target_table = source.target_table;
    if (source.write_mode === "append" || source.write_mode === "truncate_insert") {
      config.write_mode = source.write_mode;
    }
    if (source.column_mapping !== undefined) {
      if (typeof source.column_mapping === "string") {
        config.column_mapping = source.column_mapping;
      } else if (
        source.column_mapping &&
        typeof source.column_mapping === "object" &&
        !Array.isArray(source.column_mapping)
      ) {
        config.column_mapping = { ...(source.column_mapping as Record<string, string>) };
      } else {
        config.column_mapping = source.column_mapping as OperatorConfig["column_mapping"];
      }
    }
    if (typeof source.batch_size === "number" && Number.isFinite(source.batch_size)) {
      config.batch_size = source.batch_size;
    }
    if (typeof source.max_rows === "number" && Number.isFinite(source.max_rows)) {
      config.max_rows = source.max_rows;
    }
  }
  if (operator === "file_compress") {
    if (source.action === "compress" || source.action === "extract") {
      config.action = source.action;
    } else if (typeof source.action === "string") {
      config.action = source.action as FileCompressAction;
    }
    if (source.format === "zip" || source.format === "gzip") {
      config.format = source.format;
    } else if (typeof source.format === "string") {
      config.format = source.format as FileCompressFormat;
    }
    if (typeof source.source_paths === "string") {
      config.source_paths = source.source_paths;
    } else if (
      Array.isArray(source.source_paths) &&
      source.source_paths.every((item) => typeof item === "string")
    ) {
      config.source_paths = source.source_paths.join("\n");
    } else if (source.source_paths !== undefined) {
      config.source_paths = source.source_paths as string;
    }
    if (typeof source.output_path === "string") config.output_path = source.output_path;
    if (typeof source.overwrite === "boolean") config.overwrite = source.overwrite;
    else if (source.overwrite !== undefined) {
      config.overwrite = source.overwrite as boolean;
    }
  }
  if (typeof source.http_connection === "string" || typeof source.http_connection === "number") {
    config.http_connection = String(source.http_connection);
  }
  const method = readMethod(source.method);
  if (method) config.method = method;
  if (typeof source.path === "string") config.path = source.path;
  if (operator === "http_sensor" && source.headers !== undefined) {
    if (typeof source.headers === "string") {
      config.headers = source.headers;
    } else if (
      source.headers &&
      typeof source.headers === "object" &&
      !Array.isArray(source.headers)
    ) {
      config.headers = { ...(source.headers as Record<string, string>) };
    } else {
      // Keep invalid raw values visible so Save draft and Publish refuse them.
      config.headers = source.headers as OperatorConfig["headers"];
    }
  } else {
    const headers = readHeaders(source.headers);
    if (headers) config.headers = headers;
  }
  if (source.body_source === "text" || source.body_source === "file") config.body_source = source.body_source;
  if (typeof source.body === "string") config.body = source.body;
  if (typeof source.body_file === "string") config.body_file = source.body_file;
  if (typeof source.expected_status === "string") config.expected_status = source.expected_status;
  if (
    source.response_check_mode === "status_only" ||
    source.response_check_mode === "json_path_equals" ||
    source.response_check_mode === "regex"
  ) {
    config.response_check_mode = source.response_check_mode;
  } else if (operator === "http_sensor" && source.response_check_mode !== undefined) {
    config.response_check_mode = source.response_check_mode as HttpSensorCheckMode;
  }
  if (typeof source.json_path === "string") config.json_path = source.json_path;
  if ("expected_value" in source && source.expected_value !== undefined) {
    config.expected_value = source.expected_value;
  }
  if (typeof source.pattern === "string") config.pattern = source.pattern;
  if (
    typeof source.request_timeout_seconds === "number" &&
    Number.isFinite(source.request_timeout_seconds)
  ) {
    config.request_timeout_seconds = source.request_timeout_seconds;
  } else if (operator === "http_sensor" && source.request_timeout_seconds !== undefined) {
    config.request_timeout_seconds = source.request_timeout_seconds as number;
  }
  if (source.direction === "put" || source.direction === "get") config.direction = source.direction;
  if (typeof source.local_path === "string") config.local_path = source.local_path;
  if (typeof source.remote_path === "string") config.remote_path = source.remote_path;
  if (typeof source.match_pattern === "string") config.match_pattern = source.match_pattern;
  if (source.success_condition === "truthy" || source.success_condition === "row_exists") {
    config.success_condition = source.success_condition;
  }
  if (typeof source.fail_on_empty === "boolean") config.fail_on_empty = source.fail_on_empty;
  if (typeof source.external_dag_id === "string" || typeof source.external_dag_id === "number") {
    config.external_dag_id = String(source.external_dag_id);
  }
  if (typeof source.external_node_id === "string") config.external_node_id = source.external_node_id;
  if (
    source.match_mode === "aligned_schedule" ||
    source.match_mode === "latest_within_window" ||
    source.match_mode === "exact_run_id"
  ) {
    config.match_mode = source.match_mode;
  }
  if (
    typeof source.tolerance_seconds === "number" &&
    Number.isFinite(source.tolerance_seconds)
  ) {
    config.tolerance_seconds = source.tolerance_seconds;
  }
  if (
    typeof source.window_seconds === "number" &&
    Number.isFinite(source.window_seconds)
  ) {
    config.window_seconds = source.window_seconds;
  }
  if (typeof source.external_run_id === "string" || typeof source.external_run_id === "number") {
    config.external_run_id = String(source.external_run_id);
  }
  const allowedStates = readSensorStates(source.allowed_states);
  if (allowedStates) config.allowed_states = allowedStates;
  const failedStates = readSensorStates(source.failed_states);
  if (failedStates) config.failed_states = failedStates;
  if (typeof source.target_dag_id === "string" || typeof source.target_dag_id === "number") {
    config.target_dag_id = String(source.target_dag_id);
  }
  if ("inputs" in source && source.inputs !== undefined) {
    if (typeof source.inputs === "string") {
      config.inputs = source.inputs;
    } else if (
      source.inputs &&
      typeof source.inputs === "object" &&
      !Array.isArray(source.inputs)
    ) {
      config.inputs = { ...(source.inputs as Record<string, unknown>) };
    } else {
      // Keep invalid raw values visible so Save draft and Publish refuse them.
      config.inputs = source.inputs as string | Record<string, unknown>;
    }
  }
  if (typeof source.wait_for_completion === "boolean") {
    config.wait_for_completion = source.wait_for_completion;
  } else if (operator === "trigger_task" && source.wait_for_completion !== undefined) {
    // Keep invalid legacy values visible so Save draft and Publish refuse them.
    config.wait_for_completion = source.wait_for_completion as boolean;
  }
  if (source.on_conflict === "fail" || source.on_conflict === "wait") {
    config.on_conflict = source.on_conflict;
  } else if (operator === "trigger_task" && source.on_conflict !== undefined) {
    config.on_conflict = source.on_conflict as "fail" | "wait";
  }
  if (typeof source.propagate_failure === "boolean") {
    config.propagate_failure = source.propagate_failure;
  } else if (operator === "trigger_task" && source.propagate_failure !== undefined) {
    config.propagate_failure = source.propagate_failure as boolean;
  }
  if (typeof source.smtp_connection === "string" || typeof source.smtp_connection === "number") {
    config.smtp_connection = String(source.smtp_connection);
  }
  if (typeof source.to === "string") config.to = source.to;
  if (typeof source.cc === "string") config.cc = source.cc;
  if (typeof source.bcc === "string") config.bcc = source.bcc;
  if (typeof source.subject === "string") config.subject = source.subject;
  if (typeof source.body_html === "string") config.body_html = source.body_html;
  if (typeof source.attachments === "string") config.attachments = source.attachments;
  if (source.env && typeof source.env === "object" && !Array.isArray(source.env)) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(source.env as Record<string, unknown>)) {
      if (typeof value === "string") env[key] = value;
    }
    if (Object.keys(env).length > 0) config.env = env;
  }
  return { ...defaultConfig(operator), ...config };
}

/** Copy JSON-safe values for a custom plugin without applying built-in defaults. */
function readGenericConfig(raw: unknown): OperatorConfig {
  const source = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const config: OperatorConfig = {};
  for (const [key, value] of Object.entries(source)) {
    // Keep explicit null: clearing an optional plugin parameter must not
    // resurrect the manifest default after a save and reload.
    if (value === undefined) continue;
    config[key] = value;
  }
  return config;
}

function compactConfig(operator: string, config: OperatorConfig): OperatorConfig {
  if (operator === START_OPERATOR) return {};
  if (!isOperator(operator)) {
    const next: OperatorConfig = {};
    for (const [key, value] of Object.entries(config)) {
      if (value === undefined) continue;
      next[key] = value;
    }
    return next;
  }
  switch (operator) {
    case "bash":
    case "python":
    case "python_branch":
    case "python_sensor":
    case "ssh":
    case "sql_execute":
    case "sql_check":
    case "sql_branch":
    case "timedelta":
    case "branch":
    case "empty":
    case "sql_export":
    case "file_import":
    case "file_compress":
    case "http":
    case "http_sensor":
    case "sftp":
    case "sftp_sensor":
    case "sql_sensor":
    case "external_task_sensor":
    case "send_email":
    default:
      break;
  }
  const next: OperatorConfig = {};
  if (operator === "bash" || operator === "ssh") next.command = config.command ?? "";
  if (operator === "python" || operator === "python_branch") {
    const mode: PythonMode = config.mode === "file" ? "file" : "inline";
    next.mode = mode;
    if (mode === "file") {
      next.script = config.script ?? "";
      const args = (config.args ?? []).filter((item) => item !== "");
      if (args.length > 0) next.args = args;
    } else {
      next.code = config.code ?? "";
    }
  }
  if (operator === "python_sensor") {
    next.code = config.code ?? "";
    next.poke_interval_seconds = config.poke_interval_seconds ?? 30;
    if (config.soft_fail === true) next.soft_fail = true;
  }
  if (operator === "ssh") next.host = config.host ?? "";
  if (operator === "sql_execute") {
    next.data_source = config.data_source ?? "";
    next.sql = config.sql ?? "";
    // Advanced options are written only when they change the default, so old
    // snapshots stay byte-identical after a save.
    if (config.fetch_mode === "scalar" || config.fetch_mode === "first_row") {
      next.fetch_mode = config.fetch_mode;
    }
    if (config.allow_multi_statement === true) next.allow_multi_statement = true;
    if (config.autocommit === true) next.autocommit = true;
  }
  if (operator === "sql_check") {
    next.data_source = config.data_source ?? "";
    next.sql = config.sql ?? "";
    if (config.check_mode === "row_exists") next.check_mode = "row_exists";
  }
  if (operator === "sql_branch") {
    next.data_source = config.data_source ?? "";
    next.sql = config.sql ?? "";
    if (config.mode === "node_id") next.mode = "node_id";
  }
  if (operator === "empty") {
    return next;
  }
  if (operator === "timedelta") {
    const mode: WaitMode =
      config.mode === "relative_schedule" || config.mode === "target_time"
        ? config.mode
        : "duration";
    if (mode === "duration") {
      next.seconds = config.seconds ?? 0;
    } else if (mode === "relative_schedule") {
      next.mode = mode;
      next.offset_seconds = config.offset_seconds ?? 0;
    } else {
      next.mode = mode;
      next.target_time = config.target_time ?? "";
      next.timezone = config.timezone?.trim() || "UTC";
    }
    if (config.soft_fail === true) next.soft_fail = true;
  }
  if (operator === "sql_export") {
    next.data_source = config.data_source ?? "";
    next.format = config.format === "xlsx" ? "xlsx" : "csv";
    if (next.format === "xlsx") {
      next.sheets = (config.sheets ?? []).map((sheet) => ({ name: sheet.name, sql: sheet.sql }));
    } else {
      next.sql = config.sql ?? "";
      next.encoding = config.encoding === "utf-8" ? "utf-8" : "utf-8-sig";
    }
    if (config.filename) next.filename = config.filename;
    else if (config.filename_prefix) next.filename_prefix = config.filename_prefix;
    if (config.allow_download === false) next.allow_download = false;
  }
  if (operator === "file_import") {
    next.data_source = config.data_source ?? "";
    next.source_path = config.source_path ?? "";
    next.file_format =
      config.file_format === "csv" || config.file_format === "xlsx"
        ? config.file_format
        : "auto";
    if (typeof config.sheet_name === "string" && config.sheet_name.trim() !== "") {
      next.sheet_name = config.sheet_name;
    }
    next.delimiter = typeof config.delimiter === "string" ? config.delimiter : ",";
    next.encoding = typeof config.encoding === "string" ? config.encoding : "utf-8";
    next.target_table = config.target_table ?? "";
    next.write_mode =
      config.write_mode === "truncate_insert" ? "truncate_insert" : "append";
    if (config.column_mapping !== undefined && config.column_mapping !== null) {
      if (typeof config.column_mapping === "string") {
        if (config.column_mapping.trim() !== "") next.column_mapping = config.column_mapping;
      } else if (Object.keys(config.column_mapping).length > 0) {
        next.column_mapping = config.column_mapping;
      }
    }
    next.batch_size = typeof config.batch_size === "number" ? config.batch_size : 1000;
    next.max_rows = typeof config.max_rows === "number" ? config.max_rows : 100000;
  }
  if (operator === "file_compress") {
    next.action = config.action === "extract" ? "extract" : "compress";
    next.format = config.format === "gzip" ? "gzip" : "zip";
    next.source_paths = typeof config.source_paths === "string" ? config.source_paths : "";
    next.output_path = typeof config.output_path === "string" ? config.output_path : "";
    next.overwrite = config.overwrite !== false;
    if (config.allow_download === false) next.allow_download = false;
  }
  if (operator === "http") {
    next.http_connection = config.http_connection ?? "";
    next.method = readMethod(config.method) ?? "GET";
    next.path = config.path ?? "";
    next.body_source = config.body_source === "file" ? "file" : "text";
    next.expected_status = config.expected_status?.trim() ? config.expected_status : "2xx";
    const headers = (Array.isArray(config.headers) ? config.headers : []).filter(
      (header) => header.name !== "" || header.value !== "",
    );
    if (headers.length > 0) next.headers = headers;
    if (next.body_source === "file") next.body_file = config.body_file ?? "";
    else if (config.body) next.body = config.body;
    if (config.allow_download === false) next.allow_download = false;
  }
  if (operator === "http_sensor") {
    next.http_connection = config.http_connection ?? "";
    next.method =
      config.method === "HEAD" || config.method === "POST" ? config.method : "GET";
    next.path = config.path ?? "";
    const headers = config.headers;
    if (typeof headers === "string") {
      if (headers.trim() !== "") next.headers = headers;
    } else if (headers && typeof headers === "object" && !Array.isArray(headers)) {
      const entries = Object.entries(headers).filter(([name, value]) => name !== "" || value !== "");
      if (entries.length > 0) next.headers = Object.fromEntries(entries);
    } else if (Array.isArray(headers) && headers.length > 0) {
      next.headers = headers;
    }
    if (config.body) next.body = config.body;
    next.expected_status = config.expected_status?.trim() ? config.expected_status : "200";
    const mode: HttpSensorCheckMode =
      config.response_check_mode === "json_path_equals" || config.response_check_mode === "regex"
        ? config.response_check_mode
        : "status_only";
    next.response_check_mode = mode;
    if (mode === "json_path_equals") {
      next.json_path = config.json_path ?? "";
      if (config.expected_value !== undefined) next.expected_value = config.expected_value;
    } else if (mode === "regex") {
      next.pattern = config.pattern ?? "";
    }
    next.poke_interval_seconds =
      config.poke_interval_seconds ?? DEFAULT_HTTP_SENSOR_POKE_SECONDS;
    next.request_timeout_seconds =
      config.request_timeout_seconds ?? DEFAULT_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS;
  }
  if (operator === "sftp") {
    next.host = config.host ?? "";
    next.direction = config.direction === "get" ? "get" : "put";
    next.local_path = config.local_path ?? "";
    next.remote_path = config.remote_path ?? "";
    if (next.direction === "get" && config.allow_download === false) {
      next.allow_download = false;
    }
  }
  if (operator === "sftp_sensor") {
    next.host = config.host ?? "";
    next.remote_path = config.remote_path ?? "";
    next.match_pattern = config.match_pattern ?? "";
    if (config.poke_interval_seconds !== undefined) {
      next.poke_interval_seconds = config.poke_interval_seconds;
    }
    if (config.soft_fail === true) next.soft_fail = true;
    if (config.require_stable === false) next.require_stable = false;
  }
  if (operator === "sql_sensor") {
    next.data_source = config.data_source ?? "";
    next.sql = config.sql ?? "";
    next.success_condition =
      config.success_condition === "row_exists" ? "row_exists" : "truthy";
    next.poke_interval_seconds = config.poke_interval_seconds ?? 30;
    if (config.fail_on_empty === true) next.fail_on_empty = true;
    if (config.soft_fail === true) next.soft_fail = true;
  }
  if (operator === "external_task_sensor") {
    const mode: ExternalMatchMode =
      config.match_mode === "latest_within_window" || config.match_mode === "exact_run_id"
        ? config.match_mode
        : "aligned_schedule";
    next.external_dag_id = config.external_dag_id ?? "";
    next.match_mode = mode;
    const nodeId = config.external_node_id?.trim();
    if (nodeId) next.external_node_id = nodeId;
    if (mode === "aligned_schedule") {
      next.offset_seconds = config.offset_seconds ?? 0;
      next.tolerance_seconds = config.tolerance_seconds ?? 300;
    } else if (mode === "latest_within_window") {
      next.window_seconds = config.window_seconds ?? 86400;
    } else {
      next.external_run_id = config.external_run_id ?? "";
    }
    next.allowed_states =
      config.allowed_states && config.allowed_states.length > 0
        ? config.allowed_states
        : ["success"];
    next.failed_states =
      config.failed_states && config.failed_states.length > 0
        ? config.failed_states
        : ["failed", "cancelled"];
    next.poke_interval_seconds = config.poke_interval_seconds ?? 30;
    if (config.soft_fail === true) next.soft_fail = true;
  }
  if (operator === "trigger_task") {
    next.target_dag_id = config.target_dag_id ?? "";
    const inputs = config.inputs;
    if (typeof inputs === "string") {
      if (inputs.trim() !== "") next.inputs = inputs;
    } else if (inputs && typeof inputs === "object" && Object.keys(inputs).length > 0) {
      next.inputs = inputs;
    }
    next.wait_for_completion = config.wait_for_completion !== false;
    next.poke_interval_seconds = config.poke_interval_seconds ?? 15;
    next.on_conflict = config.on_conflict === "wait" ? "wait" : "fail";
    next.propagate_failure = config.propagate_failure !== false;
  }
  if (operator === "send_email") {
    next.smtp_connection = config.smtp_connection ?? "";
    next.to = config.to ?? "";
    next.cc = config.cc ?? "";
    next.bcc = config.bcc ?? "";
    next.subject = config.subject ?? "";
    next.body_html = config.body_html ?? "";
    next.attachments = config.attachments ?? "";
  }
  if (operator === "short_circuit") {
    const mode: ShortCircuitMode =
      config.mode === "template" || config.mode === "sql" ? config.mode : "xcom";
    next.mode = mode;
    if (mode === "xcom") {
      next.upstream_node_id = config.upstream_node_id ?? "";
      next.key = config.key ?? "";
      next.comparator = isShortCircuitXcomComparator(config.comparator)
        ? config.comparator
        : "truthy";
      next.value = config.value ?? "";
    } else if (mode === "template") {
      next.template = config.template ?? "";
      const comparator: ShortCircuitTemplateComparator = isShortCircuitTemplateComparator(
        config.comparator,
      )
        ? config.comparator
        : "truthy";
      next.comparator = comparator;
      if (comparator === "equals" || comparator === "not_equals") {
        next.value = config.value ?? "";
      }
    } else {
      next.data_source = config.data_source ?? "";
      next.sql = config.sql ?? "";
      next.check_mode = config.check_mode === "row_exists" ? "row_exists" : "truthy";
    }
  }
  if (operator === "branch") {
    const kind = rightKind(config);
    next.left_node = config.left_node ?? "";
    next.left_field = config.left_field ?? "";
    next.op = isBranchOp(config.op) ? config.op : "==";
    next.right_kind = kind;
    if (kind === "number" && typeof config.right === "number" && Number.isFinite(config.right)) {
      next.right = config.right;
    } else if (kind === "bool") {
      next.right = config.right === true;
    } else {
      next.right = typeof config.right === "string" ? config.right : "";
    }
  }
  if (
    (operator === "bash" ||
      operator === "python" ||
      operator === "python_branch" ||
      operator === "python_sensor") &&
    config.keep_working_directory === true
  ) {
    next.keep_working_directory = true;
  }
  if (config.timeout_seconds !== undefined) {
    // Keep explicit null (no deadline), along with invalid legacy values such
    // as an object or an array: Save and Publish refuse the invalid ones in
    // the inspector instead of dropping the key and reporting a false success.
    next.timeout_seconds = config.timeout_seconds;
  }
  if (typeof config.max_retries === "number" && Number.isFinite(config.max_retries)) {
    next.max_retries = Math.max(0, Math.min(5, Math.trunc(config.max_retries)));
  }
  if (
    typeof config.retry_delay_seconds === "number" &&
    Number.isFinite(config.retry_delay_seconds)
  ) {
    next.retry_delay_seconds = Math.max(
      0,
      Math.min(MAX_RETRY_DELAY_SECONDS, Math.trunc(config.retry_delay_seconds)),
    );
  }
  if (typeof config.retry_exponential_backoff === "boolean") {
    next.retry_exponential_backoff = config.retry_exponential_backoff;
  }
  if (
    (operator === "bash" ||
      operator === "python" ||
      operator === "python_branch" ||
      operator === "python_sensor") &&
    config.env &&
    Object.keys(config.env).length > 0
  ) {
    next.env = config.env;
  }
  return next;
}

export function isBranchOp(value: unknown): value is BranchOp {
  return typeof value === "string" && (BRANCH_OPS as readonly string[]).includes(value);
}

export function isShortCircuitComparator(value: unknown): value is ShortCircuitComparator {
  return (
    typeof value === "string" &&
    (SHORT_CIRCUIT_COMPARATORS as readonly string[]).includes(value)
  );
}

export function isShortCircuitXcomComparator(
  value: unknown,
): value is ShortCircuitXcomComparator {
  return (
    typeof value === "string" &&
    (SHORT_CIRCUIT_XCOM_COMPARATORS as readonly string[]).includes(value)
  );
}

export function isShortCircuitTemplateComparator(
  value: unknown,
): value is ShortCircuitTemplateComparator {
  return (
    typeof value === "string" &&
    (SHORT_CIRCUIT_TEMPLATE_COMPARATORS as readonly string[]).includes(value)
  );
}

export function rightKind(config: OperatorConfig): RightKind {
  if (config.right_kind === "number" || config.right_kind === "string" || config.right_kind === "bool") {
    return config.right_kind;
  }
  if (typeof config.right === "boolean") return "bool";
  if (typeof config.right === "number") return "number";
  return "string";
}

export function withRightKind(config: OperatorConfig, kind: RightKind): OperatorConfig {
  if (kind === "number") {
    const current = config.right;
    const number = typeof current === "number" && Number.isFinite(current) ? current : 0;
    return { right_kind: "number", right: number };
  }
  if (kind === "bool") {
    return { right_kind: "bool", right: config.right === true };
  }
  return { right_kind: "string", right: typeof config.right === "string" ? config.right : "" };
}

function branchDefinitionError(definition: DagDefinition): string | null {
  for (const node of definition.nodes) {
    const problem = legacyBranchDefinitionError(node, definition.edges);
    if (problem) return problem;
  }
  return null;
}

export function parseEnvText(text: string): [string, string][] {
  const entries: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    entries.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1)]);
  }
  return entries;
}

export function formatEnv(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}
