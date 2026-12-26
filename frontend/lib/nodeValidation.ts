import {
  FILE_COMPRESS_ACTIONS,
  FILE_COMPRESS_FORMATS,
  FILE_IMPORT_FORMATS,
  FILE_IMPORT_WRITE_MODES,
  MAX_HTTP_SENSOR_PATTERN_LENGTH,
  MAX_HTTP_SENSOR_POKE_SECONDS,
  MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS,
  MAX_RETRY_DELAY_SECONDS,
  MAX_SENSOR_POKE_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MAX_TRIGGER_POKE_SECONDS,
  MAX_WAIT_SECONDS,
  MIN_HTTP_SENSOR_POKE_SECONDS,
  MIN_TRIGGER_POKE_SECONDS,
  SHORT_CIRCUIT_MODES,
  SHORT_CIRCUIT_TEMPLATE_COMPARATORS,
  SHORT_CIRCUIT_XCOM_COMPARATORS,
  isBranchOp,
  isOperator,
  isShortCircuitComparator,
  parseAddressList,
  rightKind,
  timeoutSecondsError,
  type DagDefinition,
  type DagEdge,
  type DagNode,
  type OperatorConfig,
} from "@/lib/dagDefinition";

const FILE_IMPORT_TABLE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const FILE_IMPORT_COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FILE_COMPRESS_GLOB = /[*?[]/;

/** True when a relative run-folder path escapes or is malformed. */
function fileCompressPathEscapes(value: string): boolean {
  if (
    value === "" ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return true;
  }
  return value.split("/").some((part) => part === "" || part === "." || part === "..");
}

function fileCompressSourceEntries(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function fileImportMappingProblem(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "Column mapping must be a JSON object.";
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "Column mapping must be a JSON object.";
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) return null;
  const targets = new Set<string>();
  for (const [header, column] of entries) {
    if (header.trim() === "" || typeof column !== "string") {
      return "Column mapping must map headers to valid SQL column names.";
    }
    if (!FILE_IMPORT_COLUMN.test(column)) {
      return "Column mapping must map headers to valid SQL column names.";
    }
    const folded = column.toLowerCase();
    if (targets.has(folded)) {
      return "Column mapping has duplicate columns.";
    }
    targets.add(folded);
  }
  return null;
}

export type NodeValidationIssue = {
  nodeId: string;
  field: string;
  tab: "config" | "advanced";
  message: string;
};

type RuleSource = "definition" | "config" | "branch" | "timeout";

type ValidationRule = NodeValidationIssue & {
  /** The exact engineering string the legacy definitionError contract returns. */
  legacy: string;
  source: RuleSource;
};

function rule(
  node: DagNode,
  field: string,
  message: string,
  legacy: string,
  source: RuleSource = "config",
  tab: "config" | "advanced" = "config",
): ValidationRule {
  return { nodeId: node.id, field, tab, message, legacy, source };
}

function rightIsLiteral(config: OperatorConfig): boolean {
  const kind = rightKind(config);
  if (kind === "number") return typeof config.right === "number" && Number.isFinite(config.right);
  if (kind === "bool") return typeof config.right === "boolean";
  if (kind === "string") return typeof config.right === "string";
  const unexpected: never = kind;
  return unexpected;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function pokeIntervalInvalid(value: unknown): boolean {
  return (
    value !== undefined &&
    (!isFiniteNumber(value) || value < 5 || value > MAX_SENSOR_POKE_SECONDS)
  );
}

function branchEdgeIssue(node: DagNode, edges: readonly DagEdge[]): ValidationRule | null {
  if (node.operator !== "branch" && node.operator !== "sql_branch") return null;
  // node_id mode selects direct downstream ids like python_branch, so its
  // edges do not carry true/false labels.
  if (node.operator === "sql_branch" && node.config.mode === "node_id") return null;
  const outgoing = edges.filter((edge) => edge.source === node.id);
  const labels = outgoing.map((edge) => edge.label);
  const labeled =
    outgoing.length === 2 &&
    labels.includes("true") &&
    labels.includes("false") &&
    labels.every((label) => label === "true" || label === "false");
  if (labeled) return null;
  const legacy = `${node.id}: ${node.operator} requires outgoing edges labeled true and false`;
  const hasTrue = labels.includes("true");
  const hasFalse = labels.includes("false");
  let message: string;
  if (hasTrue && hasFalse) {
    message = "Connect exactly one true and one false branch.";
  } else if (!hasTrue && !hasFalse) {
    message = "Connect both true and false branches.";
  } else if (!hasTrue) {
    message = "Connect both true and false branches (missing true).";
  } else {
    message = "Connect both true and false branches (missing false).";
  }
  return rule(node, "branches", message, legacy, "branch");
}

/**
 * RE2 matches in linear time and rejects backtracking-only constructs.
 * Return the first unsupported construct so the canvas can explain it before
 * a run reaches the backend regex compiler.
 *
 * The scanner mirrors RE2's lexical rules closely enough not to flag literal
 * content: `\Q...\E` quotes everything until `\E`, the first `]` in a
 * character class is literal, and backslash-digit escapes followed by an
 * octal digit are octal character codes rather than backreferences.
 */
export function unsupportedRe2Syntax(
  pattern: string,
): "lookahead" | "lookbehind" | "backreference" | null {
  let index = 0;
  let inClass = false;
  let classFirst = false;
  while (index < pattern.length) {
    const char = pattern[index];
    if (!inClass && char === "\\" && pattern[index + 1] === "Q") {
      const closing = pattern.indexOf("\\E", index + 2);
      if (closing === -1) break;
      index = closing + 2;
      continue;
    }
    if (inClass) {
      if (char === "\\") {
        classFirst = false;
        index += 2;
        continue;
      }
      if (char === "]" && !classFirst) {
        inClass = false;
        index += 1;
        continue;
      }
      if (classFirst && char === "^") {
        index += 1;
        continue;
      }
      if (
        char === "[" &&
        (pattern[index + 1] === ":" || pattern[index + 1] === "." || pattern[index + 1] === "=")
      ) {
        const closing = pattern.indexOf(`${pattern[index + 1]}]`, index + 2);
        if (closing !== -1) {
          classFirst = false;
          index = closing + 2;
          continue;
        }
      }
      classFirst = false;
      index += 1;
      continue;
    }
    if (char === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) break;
      if (next >= "1" && next <= "9") {
        const after = pattern[index + 2];
        if (next <= "7" && after !== undefined && after >= "0" && after <= "7") {
          // `\10`, `\123`, ... are octal character escapes in RE2, not
          // backreferences. Consume up to three octal digits in total.
          let cursor = index + 2;
          let digits = 1;
          while (
            digits < 3 &&
            cursor < pattern.length &&
            pattern[cursor] >= "0" &&
            pattern[cursor] <= "7"
          ) {
            digits += 1;
            cursor += 1;
          }
          index = cursor;
          continue;
        }
        return "backreference";
      }
      if (next === "k" && pattern[index + 2] === "<") return "backreference";
      index += 2;
      continue;
    }
    if (char === "[") {
      inClass = true;
      classFirst = true;
      index += 1;
      continue;
    }
    if (char === "(" && pattern[index + 1] === "?") {
      const rest = pattern.slice(index + 2);
      if (rest.startsWith("=") || rest.startsWith("!")) return "lookahead";
      if (rest.startsWith("<=") || rest.startsWith("<!")) return "lookbehind";
      if (rest.startsWith("P=")) return "backreference";
    }
    index += 1;
  }
  return null;
}

function configRules(node: DagNode): ValidationRule[] {
  const config = node.config;
  const rules: ValidationRule[] = [];
  if (node.operator === "bash" && !config.command?.trim()) {
    rules.push(rule(node, "command", "Command is required.", "bash requires command"));
  }
  if (node.operator === "python" || node.operator === "python_branch") {
    const label = node.operator === "python" ? "python" : "python_branch";
    if (config.mode === "file") {
      const script = config.script?.trim() ?? "";
      if (!script) {
        rules.push(
          rule(node, "script", "Script file is required.", `${label} requires a script path`),
        );
      } else if (script.startsWith("/") || script.startsWith("\\")) {
        rules.push(
          rule(
            node,
            "script",
            "Script file path must be relative to PYTHON_SCRIPTS_DIR.",
            `${label} script path must be relative to PYTHON_SCRIPTS_DIR`,
          ),
        );
      } else if (script.split(/[\\/]/).includes("..")) {
        rules.push(
          rule(
            node,
            "script",
            "Script file path must not contain '..'.",
            `${label} script path must not contain ..`,
          ),
        );
      } else if (!script.endsWith(".py")) {
        rules.push(
          rule(
            node,
            "script",
            "Script file must end in .py.",
            `${label} script path must end in .py`,
          ),
        );
      }
    } else if (!config.code?.trim()) {
      rules.push(rule(node, "code", "Python code is required.", `${label} requires code`));
    }
  }
  if (node.operator === "ssh") {
    if (!config.host?.trim()) {
      rules.push(rule(node, "host", "Host is required.", "ssh requires host"));
    }
    if (!config.command?.trim()) {
      rules.push(rule(node, "command", "Command is required.", "ssh requires command"));
    }
  }
  if (node.operator === "sql_execute") {
    if (!config.data_source?.trim()) {
      rules.push(
        rule(node, "data_source", "Data source is required.", "sql_execute requires data_source"),
      );
    }
    if (!config.sql?.trim()) {
      rules.push(rule(node, "sql", "SQL is required.", "sql_execute requires sql"));
    }
    if (
      config.fetch_mode !== undefined &&
      config.fetch_mode !== "none" &&
      config.fetch_mode !== "scalar" &&
      config.fetch_mode !== "first_row"
    ) {
      rules.push(
        rule(
          node,
          "fetch_mode",
          "Publish result mode is invalid.",
          "sql_execute fetch_mode must be none, scalar, or first_row",
        ),
      );
    }
    if (config.allow_multi_statement === true && config.autocommit === true) {
      rules.push(
        rule(
          node,
          "allow_multi_statement",
          "Allow multiple statements and autocommit cannot both be enabled.",
          "sql_execute allow_multi_statement and autocommit cannot both be enabled",
        ),
      );
    }
  }
  if (node.operator === "sql_check") {
    if (!config.data_source?.trim()) {
      rules.push(
        rule(node, "data_source", "Data source is required.", "sql_check requires data_source"),
      );
    }
    if (!config.sql?.trim()) {
      rules.push(rule(node, "sql", "SQL is required.", "sql_check requires sql"));
    }
    if (
      config.check_mode !== undefined &&
      config.check_mode !== "truthy" &&
      config.check_mode !== "row_exists"
    ) {
      rules.push(
        rule(
          node,
          "check_mode",
          "Check mode is invalid.",
          "sql_check check_mode must be truthy or row_exists",
        ),
      );
    }
  }
  if (node.operator === "sql_branch") {
    if (!config.data_source?.trim()) {
      rules.push(
        rule(node, "data_source", "Data source is required.", "sql_branch requires data_source"),
      );
    }
    if (!config.sql?.trim()) {
      rules.push(rule(node, "sql", "SQL is required.", "sql_branch requires sql"));
    }
    if (config.mode !== undefined && config.mode !== "boolean" && config.mode !== "node_id") {
      rules.push(
        rule(node, "mode", "Branch mode is invalid.", "sql_branch mode must be boolean or node_id"),
      );
    }
  }
  if (node.operator === "short_circuit") {
    const mode = config.mode ?? "xcom";
    if (!(SHORT_CIRCUIT_MODES as readonly string[]).includes(String(mode))) {
      rules.push(
        rule(
          node,
          "mode",
          "Condition mode must be xcom, template, or sql.",
          "short_circuit mode must be xcom, template, or sql",
        ),
      );
    } else if (mode === "xcom") {
      if (!config.upstream_node_id?.trim()) {
        rules.push(
          rule(
            node,
            "upstream_node_id",
            "Upstream node is required.",
            "short_circuit requires upstream_node_id",
          ),
        );
      }
      if (!config.key?.trim()) {
        rules.push(rule(node, "key", "XCom key is required.", "short_circuit requires key"));
      } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.key.trim())) {
        rules.push(rule(node, "key", "XCom key is invalid.", "short_circuit key is invalid"));
      }
      const comparator = config.comparator ?? "truthy";
      if (
        !isShortCircuitComparator(comparator) ||
        !(SHORT_CIRCUIT_XCOM_COMPARATORS as readonly string[]).includes(comparator)
      ) {
        rules.push(
          rule(
            node,
            "comparator",
            "Comparator must be truthy, equals, not_equals, gt, gte, lt, lte, or contains.",
            "short_circuit comparator is invalid for xcom mode",
          ),
        );
      }
      if (config.value !== undefined && typeof config.value !== "string") {
        rules.push(
          rule(
            node,
            "value",
            "Compare value must be text.",
            "short_circuit value must be a string",
          ),
        );
      }
    } else if (mode === "template") {
      if (!config.template?.trim()) {
        rules.push(
          rule(
            node,
            "template",
            "Value template is required.",
            "short_circuit requires template",
          ),
        );
      }
      const comparator = config.comparator ?? "truthy";
      if (
        !isShortCircuitComparator(comparator) ||
        !(SHORT_CIRCUIT_TEMPLATE_COMPARATORS as readonly string[]).includes(comparator)
      ) {
        rules.push(
          rule(
            node,
            "comparator",
            "Comparator must be truthy, equals, not_equals, or non_empty.",
            "short_circuit comparator is invalid for template mode",
          ),
        );
      }
      if (config.value !== undefined && typeof config.value !== "string") {
        rules.push(
          rule(
            node,
            "value",
            "Compare value must be text.",
            "short_circuit value must be a string",
          ),
        );
      }
    } else {
      if (!config.data_source?.trim()) {
        rules.push(
          rule(
            node,
            "data_source",
            "Data source is required.",
            "short_circuit requires data_source",
          ),
        );
      }
      if (!config.sql?.trim()) {
        rules.push(rule(node, "sql", "SQL is required.", "short_circuit requires sql"));
      }
      if (
        config.check_mode !== undefined &&
        config.check_mode !== "truthy" &&
        config.check_mode !== "row_exists"
      ) {
        rules.push(
          rule(
            node,
            "check_mode",
            "Check mode is invalid.",
            "short_circuit check_mode must be truthy or row_exists",
          ),
        );
      }
    }
  }
  if (node.operator === "timedelta") {
    const mode = config.mode ?? "duration";
    if (mode === "duration") {
      if (!isFiniteNumber(config.seconds) || config.seconds < 0) {
        rules.push(
          rule(
            node,
            "seconds",
            "Wait seconds must be a number greater than or equal to 0.",
            "timedelta seconds must be a number greater than or equal to 0",
          ),
        );
      } else if (config.seconds > MAX_WAIT_SECONDS) {
        rules.push(
          rule(
            node,
            "seconds",
            `Wait seconds must not exceed ${MAX_WAIT_SECONDS}.`,
            `timedelta seconds must not exceed ${MAX_WAIT_SECONDS}`,
          ),
        );
      }
    } else if (mode === "relative_schedule") {
      if (!isFiniteNumber(config.offset_seconds) || config.offset_seconds < 0) {
        rules.push(
          rule(
            node,
            "offset_seconds",
            "Offset seconds must be a number greater than or equal to 0.",
            "timedelta offset_seconds must be a number greater than or equal to 0",
          ),
        );
      } else if (config.offset_seconds > MAX_WAIT_SECONDS) {
        rules.push(
          rule(
            node,
            "offset_seconds",
            `Offset seconds must not exceed ${MAX_WAIT_SECONDS}.`,
            `timedelta offset_seconds must not exceed ${MAX_WAIT_SECONDS}`,
          ),
        );
      }
    } else if (mode === "target_time") {
      if (!config.target_time?.trim()) {
        rules.push(
          rule(node, "target_time", "Target time is required.", "timedelta target_time is required"),
        );
      } else if (!config.target_time.includes("{{")) {
        const parsed = new Date(config.target_time);
        if (Number.isNaN(parsed.getTime())) {
          rules.push(
            rule(
              node,
              "target_time",
              "Target time must be an ISO-8601 datetime.",
              "timedelta target_time must be an ISO-8601 datetime",
            ),
          );
        }
      }
      if (config.timezone !== undefined && !config.timezone.trim()) {
        rules.push(
          rule(
            node,
            "timezone",
            "Time zone must not be empty.",
            "timedelta timezone must not be empty",
          ),
        );
      }
    } else {
      rules.push(
        rule(
          node,
          "mode",
          "Wait mode is invalid.",
          "timedelta mode must be duration, relative_schedule, or target_time",
        ),
      );
    }
    if (config.soft_fail !== undefined && typeof config.soft_fail !== "boolean") {
      rules.push(
        rule(node, "soft_fail", "Soft fail must be true or false.", "timedelta soft_fail must be true or false"),
      );
    }
  }
  if (node.operator === "file_import") {
    if (!config.data_source?.trim()) {
      rules.push(
        rule(node, "data_source", "Data source is required.", "file_import requires data_source"),
      );
    }
    if (!config.source_path?.trim()) {
      rules.push(
        rule(node, "source_path", "Source path is required.", "file_import requires source_path"),
      );
    }
    if (
      config.file_format !== undefined &&
      !(FILE_IMPORT_FORMATS as readonly string[]).includes(String(config.file_format))
    ) {
      rules.push(
        rule(
          node,
          "file_format",
          "File format must be auto, csv, or xlsx.",
          "file_import file_format must be auto, csv, or xlsx",
        ),
      );
    }
    if (
      config.write_mode !== undefined &&
      !(FILE_IMPORT_WRITE_MODES as readonly string[]).includes(String(config.write_mode))
    ) {
      rules.push(
        rule(
          node,
          "write_mode",
          "Write mode must be append or truncate_insert.",
          "file_import write_mode must be append or truncate_insert",
        ),
      );
    }
    if (config.delimiter !== undefined) {
      if (
        typeof config.delimiter !== "string" ||
        [...config.delimiter].length !== 1 ||
        /[\r\n\0]/.test(config.delimiter)
      ) {
        rules.push(
          rule(
            node,
            "delimiter",
            "Delimiter must be one character.",
            "file_import delimiter must be one character",
          ),
        );
      }
    }
    if (
      config.encoding !== undefined &&
      (typeof config.encoding !== "string" || config.encoding.trim() === "")
    ) {
      rules.push(
        rule(node, "encoding", "Encoding is invalid.", "file_import encoding is invalid"),
      );
    }
    if (!config.target_table?.trim()) {
      rules.push(
        rule(node, "target_table", "Target table is required.", "file_import requires target_table"),
      );
    } else if (!FILE_IMPORT_TABLE.test(config.target_table)) {
      rules.push(
        rule(
          node,
          "target_table",
          "Target table must be a valid SQL identifier (optional schema.table).",
          "file_import target_table is invalid",
        ),
      );
    }
    const mappingProblem = fileImportMappingProblem(config.column_mapping);
    if (mappingProblem) {
      rules.push(rule(node, "column_mapping", mappingProblem, "file_import column_mapping is invalid"));
    }
    if (
      config.batch_size !== undefined &&
      (typeof config.batch_size !== "number" || !Number.isInteger(config.batch_size))
    ) {
      rules.push(
        rule(
          node,
          "batch_size",
          "Batch size must be a whole number.",
          "file_import batch_size must be an integer",
        ),
      );
    }
    if (
      config.max_rows !== undefined &&
      (typeof config.max_rows !== "number" ||
        !Number.isInteger(config.max_rows) ||
        config.max_rows < 0)
    ) {
      rules.push(
        rule(
          node,
          "max_rows",
          "Max rows must be a whole number of 0 or more.",
          "file_import max_rows must be an integer >= 0",
        ),
      );
    }
  }
  if (node.operator === "file_compress") {
    const action = config.action === undefined ? "compress" : config.action;
    if (
      config.action !== undefined &&
      !(FILE_COMPRESS_ACTIONS as readonly string[]).includes(String(config.action))
    ) {
      rules.push(
        rule(
          node,
          "action",
          "Action must be compress or extract.",
          "file_compress action must be compress or extract",
        ),
      );
    }
    if (
      config.format !== undefined &&
      !(FILE_COMPRESS_FORMATS as readonly string[]).includes(String(config.format))
    ) {
      rules.push(
        rule(
          node,
          "format",
          "Format must be zip or gzip.",
          "file_compress format must be zip or gzip",
        ),
      );
    }
    if (config.overwrite !== undefined && typeof config.overwrite !== "boolean") {
      rules.push(
        rule(
          node,
          "overwrite",
          "Overwrite must be true or false.",
          "file_compress overwrite must be true or false",
        ),
      );
    }
    const entries = fileCompressSourceEntries(config.source_paths);
    if (typeof config.source_paths !== "string" || config.source_paths.trim() === "") {
      rules.push(
        rule(
          node,
          "source_paths",
          action === "extract" ? "Archive path is required." : "Source paths are required.",
          "file_compress requires source_paths",
        ),
      );
    } else if (entries.length === 0) {
      rules.push(
        rule(
          node,
          "source_paths",
          action === "extract" ? "Archive path is required." : "Source paths are required.",
          "file_compress requires source_paths",
        ),
      );
    } else if (entries.some((entry) => fileCompressPathEscapes(entry))) {
      rules.push(
        rule(
          node,
          "source_paths",
          "Source paths must be relative paths inside the run folder (no .., absolute paths, or backslashes).",
          "file_compress source_paths escapes the run directory",
        ),
      );
    } else if (action === "extract" && entries.length !== 1) {
      rules.push(
        rule(
          node,
          "source_paths",
          "Extract needs exactly one archive path.",
          "file_compress extract requires exactly one source path",
        ),
      );
    } else if (action === "extract" && FILE_COMPRESS_GLOB.test(entries[0])) {
      rules.push(
        rule(
          node,
          "source_paths",
          "Extract needs one archive path without wildcards.",
          "file_compress extract source_paths cannot contain globs",
        ),
      );
    }
    if (typeof config.output_path !== "string" || config.output_path.trim() === "") {
      rules.push(
        rule(
          node,
          "output_path",
          "Output path is required.",
          "file_compress requires output_path",
        ),
      );
    } else {
      const output = config.output_path.trim();
      const trailingSlash = output.endsWith("/");
      const checkable = trailingSlash ? output.replace(/\/+$/, "") : output;
      if (action === "compress" && trailingSlash) {
        rules.push(
          rule(
            node,
            "output_path",
            "Output path must name a file inside the run folder.",
            "file_compress output_path must name a file",
          ),
        );
      } else if (fileCompressPathEscapes(checkable)) {
        rules.push(
          rule(
            node,
            "output_path",
            "Output path must be a relative path inside the run folder (no .., absolute paths, or backslashes).",
            "file_compress output_path escapes the run directory",
          ),
        );
      }
    }
  }
  if (node.operator === "sql_export") {
    if (!config.data_source?.trim()) {
      rules.push(
        rule(node, "data_source", "Data source is required.", "sql_export requires data_source"),
      );
    }
    if (config.format === "xlsx") {
      if (!config.sheets || config.sheets.length === 0) {
        rules.push(rule(node, "sheets", "Add at least one sheet.", "sql_export requires sheets"));
      } else if (config.sheets.some((sheet) => !sheet.sql.trim())) {
        rules.push(
          rule(node, "sheets", "Every sheet needs SQL.", "sql_export requires sheet sql"),
        );
      }
    } else if (!config.sql?.trim()) {
      rules.push(rule(node, "sql", "SQL is required.", "sql_export requires sql"));
    }
  }
  if (node.operator === "http") {
    if (!config.http_connection?.trim()) {
      rules.push(
        rule(node, "http_connection", "HTTP connection is required.", "http requires http_connection"),
      );
    }
    if (config.body_source === "file" && !config.body_file?.trim()) {
      rules.push(rule(node, "body_file", "Body file is required.", "http requires body_file"));
    }
  }
  if (node.operator === "http_sensor") {
    if (!config.http_connection?.trim()) {
      rules.push(
        rule(
          node,
          "http_connection",
          "HTTP connection is required.",
          "http_sensor requires http_connection",
        ),
      );
    }
    if (!config.path?.trim()) {
      rules.push(rule(node, "path", "Path is required.", "http_sensor requires path"));
    }
    if (
      config.method !== undefined &&
      config.method !== "GET" &&
      config.method !== "HEAD" &&
      config.method !== "POST"
    ) {
      rules.push(
        rule(
          node,
          "method",
          "Method must be GET, HEAD, or POST.",
          "http_sensor method must be GET, HEAD, or POST",
        ),
      );
    }
    if (config.expected_status !== undefined) {
      if (typeof config.expected_status !== "string") {
        rules.push(
          rule(
            node,
            "expected_status",
            "Expected status must list codes such as 200 or 200,202.",
            "http_sensor expected_status is invalid",
          ),
        );
      } else {
        const expected = config.expected_status.trim();
        if (
          expected !== "" &&
          !expected.split(",").every((part) => /^[1-5](?:\d{2}|xx)$/.test(part.trim()))
        ) {
          rules.push(
            rule(
              node,
              "expected_status",
              "Expected status must list codes such as 200 or 200,202.",
              "http_sensor expected_status is invalid",
            ),
          );
        }
      }
    }
    if (config.headers !== undefined) {
      let parsed: unknown = config.headers;
      if (typeof config.headers === "string") {
        if (config.headers.trim() === "") {
          parsed = {};
        } else {
          try {
            parsed = JSON.parse(config.headers);
          } catch {
            parsed = null;
          }
        }
      }
      const headerPairOk = (item: unknown): boolean => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false;
        const row = item as Record<string, unknown>;
        return (
          typeof row.name === "string" &&
          row.name.trim() !== "" &&
          typeof row.value === "string" &&
          !/[\r\n\0]/.test(row.name) &&
          !/[\r\n\0]/.test(row.value)
        );
      };
      const headerEntryOk = ([name, value]: [string, unknown]): boolean =>
        name.trim() !== "" &&
        typeof value === "string" &&
        !/[\r\n\0]/.test(name) &&
        !/[\r\n\0]/.test(value);
      const headersOk =
        parsed !== null &&
        typeof parsed === "object" &&
        (Array.isArray(parsed)
          ? parsed.every(headerPairOk)
          : Object.entries(parsed as Record<string, unknown>).every(headerEntryOk));
      if (!headersOk) {
        rules.push(
          rule(
            node,
            "headers",
            "Headers must be a JSON object with string values.",
            "http_sensor headers is invalid",
          ),
        );
      }
    }
    const mode = config.response_check_mode ?? "status_only";
    if (mode !== "status_only" && mode !== "json_path_equals" && mode !== "regex") {
      rules.push(
        rule(
          node,
          "response_check_mode",
          "Response check mode is invalid.",
          "http_sensor response_check_mode is invalid",
        ),
      );
    }
    if (mode === "json_path_equals") {
      const jsonPath = config.json_path?.trim() ?? "";
      if (!jsonPath) {
        rules.push(
          rule(
            node,
            "json_path",
            "JSON path is required.",
            "http_sensor json_path is required",
          ),
        );
      } else if (jsonPath.split(".").some((segment) => segment.trim() === "")) {
        rules.push(
          rule(
            node,
            "json_path",
            "JSON path must be a dotted path such as data.status.",
            "http_sensor json_path must be a dotted path",
          ),
        );
      }
      const expected = config.expected_value;
      if (
        expected === undefined ||
        expected === null ||
        (typeof expected === "string" && expected.trim() === "")
      ) {
        rules.push(
          rule(
            node,
            "expected_value",
            "Expected value is required.",
            "http_sensor expected_value is required",
          ),
        );
      }
    }
    if (mode === "regex") {
      const pattern = config.pattern ?? "";
      if (!pattern) {
        rules.push(
          rule(
            node,
            "pattern",
            "Pattern is required.",
            "http_sensor pattern is required",
          ),
        );
      } else if (pattern.length > MAX_HTTP_SENSOR_PATTERN_LENGTH) {
        rules.push(
          rule(
            node,
            "pattern",
            `Pattern must be at most ${MAX_HTTP_SENSOR_PATTERN_LENGTH} characters.`,
            `http_sensor pattern must be at most ${MAX_HTTP_SENSOR_PATTERN_LENGTH} characters`,
          ),
        );
      } else {
        const unsupported = unsupportedRe2Syntax(pattern);
        if (unsupported) {
          rules.push(
            rule(
              node,
              "pattern",
              `RE2 does not support ${unsupported} syntax; use linear-time regex syntax instead.`,
              "http_sensor pattern must use linear-time RE2 syntax (no lookahead, lookbehind, or backreferences)",
            ),
          );
        }
      }
    }
    if (
      config.poke_interval_seconds !== undefined &&
      (!isFiniteNumber(config.poke_interval_seconds) ||
        !Number.isInteger(config.poke_interval_seconds) ||
        config.poke_interval_seconds < MIN_HTTP_SENSOR_POKE_SECONDS ||
        config.poke_interval_seconds > MAX_HTTP_SENSOR_POKE_SECONDS)
    ) {
      rules.push(
        rule(
          node,
          "poke_interval_seconds",
          `Check interval must be an integer between ${MIN_HTTP_SENSOR_POKE_SECONDS} and ${MAX_HTTP_SENSOR_POKE_SECONDS} seconds.`,
          `http_sensor poke_interval_seconds must be an integer between ${MIN_HTTP_SENSOR_POKE_SECONDS} and ${MAX_HTTP_SENSOR_POKE_SECONDS}`,
        ),
      );
    }
    if (
      config.request_timeout_seconds !== undefined &&
      (!isFiniteNumber(config.request_timeout_seconds) ||
        config.request_timeout_seconds <= 0 ||
        config.request_timeout_seconds > MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS)
    ) {
      rules.push(
        rule(
          node,
          "request_timeout_seconds",
          `Request timeout must be greater than 0 and at most ${MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS} seconds.`,
          `http_sensor request_timeout_seconds must be greater than 0 and at most ${MAX_HTTP_SENSOR_REQUEST_TIMEOUT_SECONDS}`,
        ),
      );
    }
  }
  if (node.operator === "sftp") {
    if (!config.host?.trim()) {
      rules.push(rule(node, "host", "Host is required.", "sftp requires host"));
    }
    if (config.direction !== "put" && config.direction !== "get") {
      rules.push(
        rule(node, "direction", "Direction must be Upload or Download.", "sftp requires direction"),
      );
    }
    if (!config.local_path?.trim()) {
      rules.push(rule(node, "local_path", "Local path is required.", "sftp requires local_path"));
    }
    if (!config.remote_path?.trim()) {
      rules.push(rule(node, "remote_path", "Remote path is required.", "sftp requires remote_path"));
    }
  }
  if (node.operator === "send_email") {
    if (!config.smtp_connection?.trim()) {
      rules.push(
        rule(
          node,
          "smtp_connection",
          "SMTP connection is required.",
          "send_email requires smtp_connection",
        ),
      );
    }
    const to = parseAddressList(config.to ?? "");
    const cc = parseAddressList(config.cc ?? "");
    const bcc = parseAddressList(config.bcc ?? "");
    if (to === null) {
      rules.push(rule(node, "to", "To address is invalid.", "send_email address is invalid"));
    }
    if (cc === null) {
      rules.push(rule(node, "cc", "Cc address is invalid.", "send_email address is invalid"));
    }
    if (bcc === null) {
      rules.push(rule(node, "bcc", "Bcc address is invalid.", "send_email address is invalid"));
    }
    if (to !== null && to.length === 0) {
      rules.push(rule(node, "to", "At least one recipient is required.", "send_email requires to"));
    }
    if ((config.subject ?? "").includes("\n") || (config.subject ?? "").includes("\r")) {
      rules.push(
        rule(node, "subject", "Subject must not contain line breaks.", "send_email subject is invalid"),
      );
    }
  }
  if (node.operator === "sftp_sensor") {
    if (!config.host?.trim()) {
      rules.push(rule(node, "host", "Host is required.", "sftp_sensor requires host"));
    }
    if (!config.remote_path?.trim()) {
      rules.push(
        rule(node, "remote_path", "Remote path is required.", "sftp_sensor requires remote_path"),
      );
    }
    if (!config.match_pattern?.trim()) {
      rules.push(
        rule(node, "match_pattern", "Match pattern is required.", "sftp_sensor requires match_pattern"),
      );
    } else if (config.match_pattern.includes("/") || config.match_pattern.includes("\\")) {
      rules.push(
        rule(
          node,
          "match_pattern",
          "Match pattern cannot contain path separators.",
          "sftp_sensor match_pattern is invalid",
        ),
      );
    }
    if (pokeIntervalInvalid(config.poke_interval_seconds)) {
      rules.push(
        rule(
          node,
          "poke_interval_seconds",
          `Check interval must be between 5 and ${MAX_SENSOR_POKE_SECONDS} seconds.`,
          `sftp_sensor poke_interval_seconds must be between 5 and ${MAX_SENSOR_POKE_SECONDS}`,
        ),
      );
    }
    if (config.soft_fail !== undefined && typeof config.soft_fail !== "boolean") {
      rules.push(
        rule(
          node,
          "soft_fail",
          "Soft fail must be true or false.",
          "sftp_sensor soft_fail must be true or false",
        ),
      );
    }
    if (config.require_stable !== undefined && typeof config.require_stable !== "boolean") {
      rules.push(
        rule(
          node,
          "require_stable",
          "Require stable size must be true or false.",
          "sftp_sensor require_stable must be true or false",
        ),
      );
    }
  }
  if (node.operator === "sql_sensor") {
    if (!config.data_source?.trim()) {
      rules.push(
        rule(node, "data_source", "Data source is required.", "sql_sensor requires data_source"),
      );
    }
    if (!config.sql?.trim()) {
      rules.push(rule(node, "sql", "SQL is required.", "sql_sensor requires sql"));
    }
    if (
      config.success_condition !== undefined &&
      config.success_condition !== "truthy" &&
      config.success_condition !== "row_exists"
    ) {
      rules.push(
        rule(
          node,
          "success_condition",
          "Success condition is invalid.",
          "sql_sensor success_condition must be truthy or row_exists",
        ),
      );
    }
    if (pokeIntervalInvalid(config.poke_interval_seconds)) {
      rules.push(
        rule(
          node,
          "poke_interval_seconds",
          `Check interval must be between 5 and ${MAX_SENSOR_POKE_SECONDS} seconds.`,
          `sql_sensor poke_interval_seconds must be between 5 and ${MAX_SENSOR_POKE_SECONDS}`,
        ),
      );
    }
    if (config.fail_on_empty !== undefined && typeof config.fail_on_empty !== "boolean") {
      rules.push(
        rule(
          node,
          "fail_on_empty",
          "Fail on empty must be true or false.",
          "sql_sensor fail_on_empty must be true or false",
        ),
      );
    }
    if (config.soft_fail !== undefined && typeof config.soft_fail !== "boolean") {
      rules.push(
        rule(
          node,
          "soft_fail",
          "Soft fail must be true or false.",
          "sql_sensor soft_fail must be true or false",
        ),
      );
    }
  }
  if (node.operator === "python_sensor") {
    if (!config.code?.trim()) {
      rules.push(rule(node, "code", "Python code is required.", "python_sensor requires code"));
    }
    if (pokeIntervalInvalid(config.poke_interval_seconds)) {
      rules.push(
        rule(
          node,
          "poke_interval_seconds",
          `Check interval must be between 5 and ${MAX_SENSOR_POKE_SECONDS} seconds.`,
          `python_sensor poke_interval_seconds must be between 5 and ${MAX_SENSOR_POKE_SECONDS}`,
        ),
      );
    }
    if (config.soft_fail !== undefined && typeof config.soft_fail !== "boolean") {
      rules.push(
        rule(
          node,
          "soft_fail",
          "Soft fail must be true or false.",
          "python_sensor soft_fail must be true or false",
        ),
      );
    }
  }
  if (node.operator === "external_task_sensor") {
    if (!config.external_dag_id?.trim()) {
      rules.push(
        rule(
          node,
          "external_dag_id",
          "Target task is required.",
          "external_task_sensor requires external_dag_id",
        ),
      );
    } else if (!/^[1-9][0-9]*$/.test(config.external_dag_id.trim())) {
      rules.push(
        rule(
          node,
          "external_dag_id",
          "Task id must be a positive whole number.",
          "external_task_sensor external_dag_id must be a task id",
        ),
      );
    }
    const mode = config.match_mode ?? "aligned_schedule";
    if (
      mode !== "aligned_schedule" &&
      mode !== "latest_within_window" &&
      mode !== "exact_run_id"
    ) {
      rules.push(
        rule(
          node,
          "match_mode",
          "Match mode is invalid.",
          "external_task_sensor match_mode is invalid",
        ),
      );
    }
    if (config.external_node_id !== undefined && config.external_node_id.length > 255) {
      rules.push(
        rule(
          node,
          "external_node_id",
          "Node id is too long.",
          "external_task_sensor external_node_id is invalid",
        ),
      );
    }
    if (mode === "aligned_schedule") {
      if (
        config.offset_seconds !== undefined &&
        (!isFiniteNumber(config.offset_seconds) || Math.abs(config.offset_seconds) > MAX_WAIT_SECONDS)
      ) {
        rules.push(
          rule(
            node,
            "offset_seconds",
            `Offset must be between -${MAX_WAIT_SECONDS} and ${MAX_WAIT_SECONDS} seconds.`,
            `external_task_sensor offset_seconds must be between -${MAX_WAIT_SECONDS} and ${MAX_WAIT_SECONDS}`,
          ),
        );
      }
      if (
        config.tolerance_seconds !== undefined &&
        (!isFiniteNumber(config.tolerance_seconds) ||
          config.tolerance_seconds < 0 ||
          config.tolerance_seconds > MAX_SENSOR_POKE_SECONDS)
      ) {
        rules.push(
          rule(
            node,
            "tolerance_seconds",
            `Tolerance must be between 0 and ${MAX_SENSOR_POKE_SECONDS} seconds.`,
            `external_task_sensor tolerance_seconds must be between 0 and ${MAX_SENSOR_POKE_SECONDS}`,
          ),
        );
      }
    }
    if (mode === "latest_within_window") {
      if (
        config.window_seconds !== undefined &&
        (!isFiniteNumber(config.window_seconds) ||
          config.window_seconds < 60 ||
          config.window_seconds > MAX_WAIT_SECONDS)
      ) {
        rules.push(
          rule(
            node,
            "window_seconds",
            `Window must be between 60 and ${MAX_WAIT_SECONDS} seconds.`,
            `external_task_sensor window_seconds must be between 60 and ${MAX_WAIT_SECONDS}`,
          ),
        );
      }
    }
    if (mode === "exact_run_id") {
      const runId = config.external_run_id?.trim() ?? "";
      if (!runId) {
        rules.push(
          rule(
            node,
            "external_run_id",
            "Run id is required.",
            "external_task_sensor requires external_run_id",
          ),
        );
      } else if (!runId.includes("{{") && !/^[1-9][0-9]*$/.test(runId)) {
        rules.push(
          rule(
            node,
            "external_run_id",
            "Run id must be a positive whole number or a template.",
            "external_task_sensor external_run_id must be a run id or template",
          ),
        );
      }
    }
    for (const [field, states] of [
      ["allowed_states", config.allowed_states],
      ["failed_states", config.failed_states],
    ] as const) {
      if (
        states !== undefined &&
        (states.length === 0 ||
          states.some(
            (state) =>
              state !== "queued" &&
              state !== "running" &&
              state !== "rescheduled" &&
              state !== "success" &&
              state !== "failed" &&
              state !== "cancelled",
          ))
      ) {
        const message =
          field === "allowed_states"
            ? "Select at least one valid success state."
            : "Select at least one valid fail-fast state.";
        rules.push(
          rule(
            node,
            field,
            message,
            `external_task_sensor ${field} is invalid`,
          ),
        );
      }
    }
    if (pokeIntervalInvalid(config.poke_interval_seconds)) {
      rules.push(
        rule(
          node,
          "poke_interval_seconds",
          `Check interval must be between 5 and ${MAX_SENSOR_POKE_SECONDS} seconds.`,
          `external_task_sensor poke_interval_seconds must be between 5 and ${MAX_SENSOR_POKE_SECONDS}`,
        ),
      );
    }
    if (config.soft_fail !== undefined && typeof config.soft_fail !== "boolean") {
      rules.push(
        rule(
          node,
          "soft_fail",
          "Soft fail must be true or false.",
          "external_task_sensor soft_fail must be true or false",
        ),
      );
    }
  }
  if (node.operator === "trigger_task") {
    const target = config.target_dag_id?.trim() ?? "";
    if (!target) {
      rules.push(
        rule(
          node,
          "target_dag_id",
          "Target task is required.",
          "trigger_task requires target_dag_id",
        ),
      );
    } else if (!/^[1-9][0-9]*$/.test(target)) {
      rules.push(
        rule(
          node,
          "target_dag_id",
          "Task id must be a positive whole number.",
          "trigger_task target_dag_id must be a task id",
        ),
      );
    }
    const rawInputs = config.inputs;
    if (rawInputs !== undefined) {
      let invalid = false;
      if (typeof rawInputs === "string") {
        const trimmed = rawInputs.trim();
        if (trimmed !== "" && !trimmed.includes("{{")) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            invalid =
              parsed === null || typeof parsed !== "object" || Array.isArray(parsed);
          } catch {
            invalid = true;
          }
        }
      } else {
        invalid = rawInputs === null || typeof rawInputs !== "object" || Array.isArray(rawInputs);
      }
      if (invalid) {
        rules.push(
          rule(
            node,
            "inputs",
            "Inputs must be a JSON object.",
            "trigger_task inputs must be a JSON object",
          ),
        );
      }
    }
    if (config.wait_for_completion !== undefined && typeof config.wait_for_completion !== "boolean") {
      rules.push(
        rule(
          node,
          "wait_for_completion",
          "Wait for completion must be true or false.",
          "trigger_task wait_for_completion must be true or false",
        ),
      );
    }
    if (config.propagate_failure !== undefined && typeof config.propagate_failure !== "boolean") {
      rules.push(
        rule(
          node,
          "propagate_failure",
          "Propagate failure must be true or false.",
          "trigger_task propagate_failure must be true or false",
        ),
      );
    }
    if (
      config.on_conflict !== undefined &&
      config.on_conflict !== "fail" &&
      config.on_conflict !== "wait"
    ) {
      rules.push(
        rule(
          node,
          "on_conflict",
          "Conflict handling must be fail or wait.",
          "trigger_task on_conflict must be fail or wait",
        ),
      );
    }
    if (
      config.poke_interval_seconds !== undefined &&
      (!isFiniteNumber(config.poke_interval_seconds) ||
        config.poke_interval_seconds < MIN_TRIGGER_POKE_SECONDS ||
        config.poke_interval_seconds > MAX_TRIGGER_POKE_SECONDS)
    ) {
      rules.push(
        rule(
          node,
          "poke_interval_seconds",
          `Check interval must be between ${MIN_TRIGGER_POKE_SECONDS} and ${MAX_TRIGGER_POKE_SECONDS} seconds.`,
          `trigger_task poke_interval_seconds must be between ${MIN_TRIGGER_POKE_SECONDS} and ${MAX_TRIGGER_POKE_SECONDS}`,
        ),
      );
    }
  }
  if (node.operator === "branch") {
    if (!config.left_node?.trim()) {
      rules.push(
        rule(node, "left_node", "Value from is required.", "branch requires an upstream node"),
      );
    }
    if (!config.left_field?.trim() || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.left_field.trim())) {
      rules.push(
        rule(
          node,
          "left_field",
          "Output field must be a valid field name.",
          "branch requires a pass_output field",
        ),
      );
    }
    if (!isBranchOp(config.op)) {
      rules.push(
        rule(node, "op", "Condition is invalid.", "branch op must be ==, !=, >, >=, <, or <="),
      );
    }
    if (!rightIsLiteral(config)) {
      rules.push(
        rule(
          node,
          "right",
          "Target must match the selected type.",
          "branch right must be a number, string, or bool",
        ),
      );
    }
  }
  const timeoutLegacy = timeoutSecondsError(config.timeout_seconds);
  if (timeoutLegacy) {
    rules.push(
      rule(
        node,
        "timeout_seconds",
        `Timeout must be a number between 0 and ${MAX_TIMEOUT_SECONDS} seconds.`,
        timeoutLegacy,
        "timeout",
        "advanced",
      ),
    );
  }
  const control =
    node.operator === "start" ||
    node.operator === "branch" ||
    node.operator === "empty" ||
    (node.operator === "short_circuit" && config.mode !== "sql");
  const hasRetryDelay = Object.prototype.hasOwnProperty.call(config, "retry_delay_seconds");
  const hasRetryBackoff = Object.prototype.hasOwnProperty.call(
    config,
    "retry_exponential_backoff",
  );
  if (control) {
    if (hasRetryDelay) {
      rules.push(
        rule(
          node,
          "retry_delay_seconds",
          "Retry settings are not available on control nodes.",
          "control nodes do not support retry_delay_seconds",
          "config",
          "advanced",
        ),
      );
    }
    if (hasRetryBackoff) {
      rules.push(
        rule(
          node,
          "retry_exponential_backoff",
          "Retry settings are not available on control nodes.",
          "control nodes do not support retry_exponential_backoff",
          "config",
          "advanced",
        ),
      );
    }
  } else {
    if (hasRetryDelay) {
      const delay = config.retry_delay_seconds;
      if (
        typeof delay !== "number" ||
        !Number.isInteger(delay) ||
        delay < 0 ||
        delay > MAX_RETRY_DELAY_SECONDS
      ) {
        rules.push(
          rule(
            node,
            "retry_delay_seconds",
            `Retry delay must be a whole number between 0 and ${MAX_RETRY_DELAY_SECONDS} seconds.`,
            `retry_delay_seconds must be an integer between 0 and ${MAX_RETRY_DELAY_SECONDS}`,
            "config",
            "advanced",
          ),
        );
      }
    }
    if (hasRetryBackoff && typeof config.retry_exponential_backoff !== "boolean") {
      rules.push(
        rule(
          node,
          "retry_exponential_backoff",
          "Exponential backoff must be true or false.",
          "retry_exponential_backoff must be true or false",
          "config",
          "advanced",
        ),
      );
    }
  }
  if (config.env && typeof config.env === "object" && !Array.isArray(config.env)) {
    for (const key of Object.keys(config.env)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        rules.push(
          rule(
            node,
            "env",
            `Invalid environment key "${key}". Use letters, digits, and underscores only; cannot start with a digit.`,
            `${node.id}: env key '${key}' must match [A-Za-z_][A-Za-z0-9_]*`,
            "config",
            "advanced",
          ),
        );
        break;
      }
    }
  }
  return rules;
}

function nodeRules(
  node: DagNode,
  edges: readonly DagEdge[],
  allNodes?: readonly DagNode[],
): ValidationRule[] {
  const rules: ValidationRule[] = [];
  if (!node.display_name?.trim()) {
    rules.push(
      rule(
        node,
        "display_name",
        "Node label is required.",
        `${node.id}: display name is required`,
        "definition",
      ),
    );
  }
  if (node.operator === "start") return rules;
  // A custom plugin validates its own required params on the backend. Keeping
  // unknown operators publishable lets an exported graph survive a plugin
  // removal and keeps the canvas editable.
  if (!isOperator(node.operator)) return rules;
  rules.push(...configRules(node));
  const edgeIssue = branchEdgeIssue(node, edges);
  if (edgeIssue) rules.push(edgeIssue);
  if (node.operator === "branch") {
    const parents = edges.filter((edge) => edge.target === node.id).map((edge) => edge.source);
    if (node.config.left_node?.trim() && !parents.includes(node.config.left_node)) {
      rules.push(
        rule(
          node,
          "left_node",
          "Value from must be a direct upstream node.",
          `${node.id}: branch left node must be a direct upstream node`,
          "branch",
        ),
      );
    }
  }
  if (node.operator === "short_circuit" && (node.config.mode ?? "xcom") === "xcom") {
    const parents = edges.filter((edge) => edge.target === node.id).map((edge) => edge.source);
    if (
      node.config.upstream_node_id?.trim() &&
      !parents.includes(node.config.upstream_node_id.trim())
    ) {
      rules.push(
        rule(
          node,
          "upstream_node_id",
          "Upstream node must be a direct upstream node.",
          `${node.id}: short_circuit upstream node must be a direct upstream node`,
          "branch",
        ),
      );
    }
  }
  void allNodes;
  return rules;
}

/**
 * Structured per-node validation issues with human-readable English messages.
 * Rules mirror the legacy `configError` and `branchDefinitionError` checks in
 * the same priority order, with the timeout check tagged as the Advanced tab.
 */
export function nodeValidationIssues(
  node: DagNode,
  edges: readonly DagEdge[],
  allNodes?: readonly DagNode[],
): NodeValidationIssue[] {
  return nodeRules(node, edges, allNodes).map(({ nodeId, field, tab, message }) => ({
    nodeId,
    field,
    tab,
    message,
  }));
}

/** All per-node validation issues for a definition, in node order. */
export function definitionValidationIssues(definition: DagDefinition): NodeValidationIssue[] {
  return definition.nodes.flatMap((node) =>
    nodeValidationIssues(node, definition.edges, definition.nodes),
  );
}

/** Legacy engineering string for configError; kept for definitionError parity. */
export function legacyConfigError(node: DagNode): string | null {
  if (node.operator === "start") return null;
  if (!isOperator(node.operator)) return null;
  const first = configRules(node).find(
    (item) => item.source === "config" || item.source === "timeout",
  );
  return first ? first.legacy : null;
}

/** Legacy engineering error for branchDefinitionError; exact old contract. */
export function legacyBranchDefinitionError(
  node: DagNode,
  edges: readonly DagEdge[],
): string | null {
  if (node.operator !== "branch" && node.operator !== "sql_branch") return null;
  if (node.operator === "sql_branch" && node.config.mode === "node_id") return null;
  const edgeIssue = branchEdgeIssue(node, edges);
  if (edgeIssue) return edgeIssue.legacy;
  if (node.operator !== "branch") return null;
  const parents = edges.filter((edge) => edge.target === node.id).map((edge) => edge.source);
  if (!node.config.left_node || !parents.includes(node.config.left_node)) {
    return `${node.id}: branch left node must be a direct upstream node`;
  }
  return null;
}
