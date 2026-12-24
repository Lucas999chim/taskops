/**
 * Deterministic, dependency-free diff between two Task (DAG) definitions.
 *
 * Pure functions only: no React, no network. Definitions are treated as
 * untrusted JSON, so malformed snapshots degrade to empty graphs instead of
 * throwing. Secret-looking values (passwords, tokens, credentials, sensitive
 * headers) are masked before they reach diff lines, even though Task
 * definitions normally hold only connection ids and names.
 */

type JsonRecord = Record<string, unknown>;

export const MULTILINE_FIELD_KEYS: ReadonlySet<string> = new Set([
  "script",
  "sql",
  "command",
  "body",
  "body_html",
  "code",
  "content",
  "message",
]);

const REDACTED = "[redacted]";

const SENSITIVE_KEY =
  /(?:^|[_-])(?:api[_-]?key|apikey|auth|authorization|cookie|credential|credentials|passphrase|passwd|password|private[_-]?key|secret|secrets|token|tokens)(?:$|[_-])/i;

const ENV_FIELD_KEYS = new Set(["env", "environment", "env_vars", "envvars"]);
const ENV_PREFIX_KEYWORDS = ["env", "export", "set"] as const;

type EnvLineParts = {
  prefix: string;
  name: string;
  separator: string;
  value: string;
};

function isWhitespaceChar(char: string): boolean {
  return /\s/.test(char);
}

function isEnvKeyStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isEnvKeyChar(code: number): boolean {
  return (
    isEnvKeyStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 46
  );
}

function matchEnvPrefixKeyword(line: string, index: number): string | null {
  for (const keyword of ENV_PREFIX_KEYWORDS) {
    const next = index + keyword.length;
    if (next >= line.length) continue;
    if (line.slice(index, next).toLowerCase() !== keyword) continue;
    if (!isWhitespaceChar(line[next])) continue;
    return keyword;
  }
  return null;
}

/**
 * Parse one env/header line in a single left-to-right pass. Handles
 * `KEY=value`, `KEY: value`, `export [-n] KEY=value`, `set KEY=value`,
 * `env KEY=value` (prefix keywords are case-insensitive), commented
 * `# KEY=value` lines, and header-style `Authorization: Bearer ...` lines.
 * The scanner keeps linear time on hostile input such as long `#` runs.
 */
function parseEnvLine(line: string): EnvLineParts | null {
  const length = line.length;
  let index = 0;

  while (index < length && isWhitespaceChar(line[index])) index += 1;
  let allowExportFlag = false;
  while (index < length) {
    if (line[index] === "#") {
      while (index < length && line[index] === "#") index += 1;
      while (index < length && isWhitespaceChar(line[index])) index += 1;
      continue;
    }
    if (allowExportFlag && line.startsWith("-n", index)) {
      const next = index + 2;
      if (next < length && isWhitespaceChar(line[next])) {
        index = next;
        while (index < length && isWhitespaceChar(line[index])) index += 1;
        allowExportFlag = false;
        continue;
      }
    }
    const keyword = matchEnvPrefixKeyword(line, index);
    if (keyword === null) break;
    index += keyword.length;
    while (index < length && isWhitespaceChar(line[index])) index += 1;
    allowExportFlag = keyword === "export";
  }

  if (index >= length || !isEnvKeyStart(line.charCodeAt(index))) return null;
  const keyStart = index;
  index += 1;
  while (index < length && isEnvKeyChar(line.charCodeAt(index))) index += 1;
  const name = line.slice(keyStart, index);

  const separatorStart = index;
  while (index < length && isWhitespaceChar(line[index])) index += 1;
  if (index >= length || (line[index] !== ":" && line[index] !== "=")) return null;
  index += 1;
  while (index < length && isWhitespaceChar(line[index])) index += 1;

  return {
    prefix: line.slice(0, keyStart),
    name,
    separator: line.slice(separatorStart, index),
    value: line.slice(index),
  };
}

const MAX_LCS_CELLS = 4_000_000;

export type DiffLineType = "same" | "add" | "remove";

export type DiffLine = {
  type: DiffLineType;
  leftLine: number | null;
  rightLine: number | null;
  text: string;
};

export type FieldDiff = {
  path: string;
  label: string;
  kind: "lines" | "json";
  before: unknown;
  after: unknown;
  lines: DiffLine[];
  masked?: boolean;
};

export type DiffNodeSummary = {
  id: string;
  label: string;
  operator: string;
};

export type NodeDiffStatus = "added" | "removed" | "modified" | "unchanged";

export type NodeDiff = {
  id: string;
  label: string;
  operator: string;
  status: NodeDiffStatus;
  before: DiffNodeSummary | null;
  after: DiffNodeSummary | null;
  fields: FieldDiff[];
  /** Signed pretty JSON for an added or removed node; empty for other states. */
  snapshotLines: DiffLine[];
};

export type EdgeDiffStatus = "added" | "removed" | "unchanged";

export type EdgeDiff = {
  key: string;
  source: string;
  target: string;
  label: string | null;
  display: string;
  status: EdgeDiffStatus;
};

export type SchemaChangeStatus = "added" | "removed" | "modified" | "unchanged";

export type VariableDiff = {
  name: string;
  status: SchemaChangeStatus;
  before: unknown;
  after: unknown;
  masked: boolean;
  lines: DiffLine[];
};

export type InputDiff = {
  name: string;
  status: SchemaChangeStatus;
  before: JsonRecord | null;
  after: JsonRecord | null;
  fields: FieldDiff[];
  lines: DiffLine[];
};

export type VersionDiffSummary = {
  added: number;
  removed: number;
  modified: number;
  unchanged: number;
  addedEdges: number;
  removedEdges: number;
  edgeChanges: number;
  variableChanges: number;
  inputChanges: number;
  taskFieldChanges: number;
  taskChanges: number;
};

export type VersionDiff = {
  identical: boolean;
  variables: VariableDiff[];
  inputs: InputDiff[];
  taskFields: FieldDiff[];
  nodes: NodeDiff[];
  edges: EdgeDiff[];
  summary: VersionDiffSummary;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeValue(item)));
  }
  if (isRecord(value)) {
    const out: JsonRecord = {};
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      if (child !== undefined) out[key] = normalizeValue(child);
    }
    return out;
  }
  return value;
}

/** Key-order-independent serialization used for equality checks. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  return JSON.stringify(normalizeValue(value));
}

export function prettyJson(value: unknown): string {
  if (value === undefined) return "undefined";
  return JSON.stringify(normalizeValue(value), null, 2);
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Split camelCase boundaries in one linear pass so accessToken/clientSecret
 * match the same rules as snake_case. Equivalent to inserting "_" between
 * `[a-z0-9][A-Z]` and before the last uppercase of an `[A-Z]+` run followed by
 * lowercase, without the regex backtracking that made long runs quadratic.
 */
export function normalizeSensitiveKey(key: string): string {
  const length = key.length;
  const out: string[] = [];
  let index = 0;
  while (index < length) {
    const code = key.charCodeAt(index);
    if (isAsciiUpper(code)) {
      const start = index;
      index += 1;
      while (index < length && isAsciiUpper(key.charCodeAt(index))) index += 1;
      if (start > 0) {
        const previous = key.charCodeAt(start - 1);
        if (isAsciiLower(previous) || isAsciiDigit(previous)) out.push("_");
      }
      const runLength = index - start;
      const followedByLower = index < length && isAsciiLower(key.charCodeAt(index));
      if (followedByLower && runLength >= 2) {
        out.push(key.slice(start, index - 1), "_", key.slice(index - 1, index));
      } else {
        out.push(key.slice(start, index));
      }
      continue;
    }
    out.push(key[index]);
    index += 1;
  }
  return out.join("");
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || SENSITIVE_KEY.test(normalizeSensitiveKey(key));
}

function isEnvFieldKey(key: string | undefined): boolean {
  return key !== undefined && ENV_FIELD_KEYS.has(key.toLowerCase());
}

type RedactionResult = { value: unknown; masked: boolean };

/** Mask secret-looking values in string-typed env fields (`KEY=VALUE` lines). */
function redactEnvText(text: string): RedactionResult {
  let masked = false;
  const lines = text.split(/(\r\n|\n|\r)/);
  const out = lines.map((line) => {
    const parts = parseEnvLine(line);
    if (!parts) return line;
    const { prefix, name, separator, value } = parts;
    if (!isSensitiveKey(name) || value === "") return line;
    masked = true;
    return `${prefix}${name}${separator}${REDACTED}`;
  });
  return { value: out.join(""), masked };
}

function redactSensitiveValue(value: unknown): RedactionResult {
  const hide = value !== undefined && value !== null && value !== "";
  return { value: hide ? REDACTED : value, masked: hide };
}

/** Shared marker when raw secret values changed but every visible value is hidden. */
function redactedChangeLines(): DiffLine[] {
  return [
    { type: "remove", leftLine: null, rightLine: null, text: REDACTED },
    { type: "add", leftLine: null, rightLine: null, text: `${REDACTED} (changed)` },
  ];
}

function redactValue(value: unknown, key?: string): RedactionResult {
  if (key !== undefined && isSensitiveKey(key)) {
    return redactSensitiveValue(value);
  }
  if (typeof value === "string" && isEnvFieldKey(key)) {
    return redactEnvText(value);
  }
  if (Array.isArray(value)) {
    let masked = false;
    const items = value.map((item) => {
      if (isRecord(item) && typeof item.name === "string" && isSensitiveKey(item.name)) {
        let itemMasked = false;
        const out: JsonRecord = {};
        for (const childKey of Object.keys(item)) {
          if (childKey === "value" || childKey === "default") {
            const raw = item[childKey];
            const hide = raw !== undefined && raw !== null && raw !== "";
            if (hide) itemMasked = true;
            out[childKey] = hide ? REDACTED : raw;
          } else {
            const child = redactValue(item[childKey], childKey);
            itemMasked = itemMasked || child.masked;
            out[childKey] = child.value;
          }
        }
        masked = masked || itemMasked;
        return out;
      }
      const child = redactValue(item);
      masked = masked || child.masked;
      return child.value;
    });
    return { value: items, masked };
  }
  if (isRecord(value)) {
    let masked = false;
    const out: JsonRecord = {};
    for (const childKey of Object.keys(value)) {
      const child = redactValue(value[childKey], childKey);
      masked = masked || child.masked;
      out[childKey] = child.value;
    }
    return { value: out, masked };
  }
  return { value, masked: false };
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Line diff using a longest-common-subsequence table. Removals come before
 * additions when both choices keep the same LCS length, so replacements read
 * as "-old" then "+new". Line numbers are 1-based on each side.
 */
export function diffLines(beforeText: string | null, afterText: string | null): DiffLine[] {
  const left = beforeText === null ? [] : splitLines(beforeText);
  const right = afterText === null ? [] : splitLines(afterText);
  const rows: DiffLine[] = [];
  const n = left.length;
  const m = right.length;

  if (n === 0) {
    return right.map((text, index) => ({
      type: "add",
      leftLine: null,
      rightLine: index + 1,
      text,
    }));
  }
  if (m === 0) {
    return left.map((text, index) => ({
      type: "remove",
      leftLine: index + 1,
      rightLine: null,
      text,
    }));
  }
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...left.map((text, index) => ({
        type: "remove" as const,
        leftLine: index + 1,
        rightLine: null,
        text,
      })),
      ...right.map((text, index) => ({
        type: "add" as const,
        leftLine: null,
        rightLine: index + 1,
        text,
      })),
    ];
  }

  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        left[i] === right[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && left[i] === right[j]) {
      rows.push({ type: "same", leftLine: i + 1, rightLine: j + 1, text: left[i] });
      i += 1;
      j += 1;
    } else if (
      j < m &&
      (i === n || table[i * width + j + 1] > table[(i + 1) * width + j])
    ) {
      rows.push({ type: "add", leftLine: null, rightLine: j + 1, text: right[j] });
      j += 1;
    } else {
      rows.push({ type: "remove", leftLine: i + 1, rightLine: null, text: left[i] });
      i += 1;
    }
  }
  return rows;
}

function isLineField(key: string, before: unknown, after: unknown): boolean {
  const beforeString = typeof before === "string";
  const afterString = typeof after === "string";
  if (!beforeString && !afterString) return false;
  // A malformed snapshot with an object under a text key falls back to JSON.
  if (before !== undefined && !beforeString) return false;
  if (after !== undefined && !afterString) return false;
  if (MULTILINE_FIELD_KEYS.has(key)) return true;
  return (
    (beforeString && /[\r\n]/.test(before as string)) ||
    (afterString && /[\r\n]/.test(after as string))
  );
}

function textForValue(value: unknown, kind: "lines" | "json"): string {
  if (kind === "json") return prettyJson(value);
  return typeof value === "string" ? value : String(value);
}

export function buildFieldDiff(
  path: string,
  label: string,
  before: unknown,
  after: unknown,
  options: { sensitive?: boolean } = {},
): FieldDiff | null {
  if (canonicalJson(before) === canonicalJson(after)) return null;
  const beforeRedaction = options.sensitive
    ? redactSensitiveValue(before)
    : redactValue(before, label);
  const afterRedaction = options.sensitive
    ? redactSensitiveValue(after)
    : redactValue(after, label);
  const masked = beforeRedaction.masked || afterRedaction.masked;
  const kind: "lines" | "json" = isLineField(label, before, after) ? "lines" : "json";
  const beforeValue = beforeRedaction.value;
  const afterValue = afterRedaction.value;

  let lines: DiffLine[];
  if (masked && canonicalJson(beforeValue) === canonicalJson(afterValue)) {
    // The raw values differ, but everything visible was masked. Show that the
    // secret changed without leaking either side.
    lines = redactedChangeLines();
  } else {
    const beforeText = before === undefined ? null : textForValue(beforeValue, kind);
    const afterText = after === undefined ? null : textForValue(afterValue, kind);
    lines = diffLines(beforeText, afterText);
  }

  return {
    path,
    label,
    kind,
    before: beforeValue,
    after: afterValue,
    lines,
    ...(masked ? { masked: true } : {}),
  };
}

function readDefinition(value: unknown): {
  nodes: JsonRecord[];
  edges: JsonRecord[];
  variables: JsonRecord[];
  extras: JsonRecord;
} {
  const record = isRecord(value) ? value : {};
  const nodes: JsonRecord[] = [];
  const seenNodes = new Set<string>();
  if (Array.isArray(record.nodes)) {
    for (const item of record.nodes) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === "string" ? item.id : "";
      if (id === "" || seenNodes.has(id)) continue;
      seenNodes.add(id);
      nodes.push(item);
    }
  }
  const edges: JsonRecord[] = [];
  const seenEdges = new Set<string>();
  if (Array.isArray(record.edges)) {
    for (const item of record.edges) {
      if (!isRecord(item)) continue;
      const source = typeof item.source === "string" ? item.source : "";
      const target = typeof item.target === "string" ? item.target : "";
      if (source === "" || target === "") continue;
      const label = typeof item.label === "string" && item.label !== "" ? item.label : null;
      const key = edgeIdentity(source, target, label);
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      edges.push({ ...item, source, target, ...(label ? { label } : {}) });
    }
  }
  const variables: JsonRecord[] = [];
  const seenVariables = new Set<string>();
  if (Array.isArray(record.variables)) {
    for (const item of record.variables) {
      if (!isRecord(item)) continue;
      const name = typeof item.name === "string" ? item.name : "";
      if (name === "" || seenVariables.has(name)) continue;
      seenVariables.add(name);
      variables.push(item);
    }
  }
  const extras: JsonRecord = {};
  for (const key of Object.keys(record).sort()) {
    if (key === "nodes" || key === "edges" || key === "variables") continue;
    extras[key] = record[key];
  }
  return { nodes, edges, variables, extras };
}

function edgeIdentity(source: string, target: string, label: string | null): string {
  return `${source}\u0000${target}\u0000${label ?? ""}`;
}

function nodeLabel(node: JsonRecord): string {
  const display = typeof node.display_name === "string" ? node.display_name.trim() : "";
  return display || String(node.id ?? "");
}

function nodeOperator(node: JsonRecord): string {
  return typeof node.operator === "string" ? node.operator : "";
}

function nodeSummary(node: JsonRecord): DiffNodeSummary {
  return {
    id: String(node.id ?? ""),
    label: nodeLabel(node),
    operator: nodeOperator(node),
  };
}

function redactNodeSnapshot(node: JsonRecord): unknown {
  const withSafeInputs: JsonRecord = { ...node };
  if (Array.isArray(node.inputs)) {
    withSafeInputs.inputs = node.inputs.map((item) =>
      isRecord(item) ? sanitizeInputField(item) : item,
    );
  }
  return redactValue(withSafeInputs).value;
}

function snapshotLines(node: JsonRecord, status: "added" | "removed"): DiffLine[] {
  const lines = splitLines(prettyJson(redactNodeSnapshot(node)));
  return lines.map((text, index) => ({
    type: status === "added" ? "add" : "remove",
    leftLine: status === "removed" ? index + 1 : null,
    rightLine: status === "added" ? index + 1 : null,
    text,
  }));
}

function diffNode(beforeNode: JsonRecord, afterNode: JsonRecord): NodeDiff {
  const id = String(beforeNode.id ?? afterNode.id ?? "");
  const summary = nodeSummary(afterNode);
  const fields: FieldDiff[] = [];

  const beforeConfig = isRecord(beforeNode.config) ? beforeNode.config : {};
  const afterConfig = isRecord(afterNode.config) ? afterNode.config : {};
  const configKeys = new Set([...Object.keys(beforeConfig), ...Object.keys(afterConfig)]);
  for (const key of [...configKeys].sort()) {
    const field = buildFieldDiff(
      `config.${key}`,
      key,
      beforeConfig[key],
      afterConfig[key],
    );
    if (field) fields.push(field);
  }

  // Inputs live on the Start node in storage but are task-level schema, so
  // they are compared once under diff.inputs instead of per node.
  const topKeys = new Set<string>();
  for (const key of Object.keys(beforeNode)) {
    if (key !== "id" && key !== "config" && key !== "inputs") topKeys.add(key);
  }
  for (const key of Object.keys(afterNode)) {
    if (key !== "id" && key !== "config" && key !== "inputs") topKeys.add(key);
  }
  for (const key of [...topKeys].sort()) {
    const field = buildFieldDiff(
      key,
      key,
      beforeNode[key],
      afterNode[key],
    );
    if (field) fields.push(field);
  }

  const status: NodeDiffStatus = fields.length === 0 ? "unchanged" : "modified";
  return {
    id,
    label: summary.label,
    operator: summary.operator,
    status,
    before: nodeSummary(beforeNode),
    after: summary,
    fields,
    snapshotLines: [],
  };
}

function diffNodes(beforeNodes: JsonRecord[], afterNodes: JsonRecord[]): NodeDiff[] {
  const afterById = new Map<string, JsonRecord>();
  for (const node of afterNodes) afterById.set(String(node.id), node);
  const seen = new Set<string>();
  const result: NodeDiff[] = [];

  for (const beforeNode of beforeNodes) {
    const id = String(beforeNode.id);
    seen.add(id);
    const afterNode = afterById.get(id);
    if (!afterNode) {
      const summary = nodeSummary(beforeNode);
      result.push({
        id,
        label: summary.label,
        operator: summary.operator,
        status: "removed",
        before: summary,
        after: null,
        fields: [],
        snapshotLines: snapshotLines(beforeNode, "removed"),
      });
      continue;
    }
    result.push(diffNode(beforeNode, afterNode));
  }
  for (const afterNode of afterNodes) {
    const id = String(afterNode.id);
    if (seen.has(id)) continue;
    const summary = nodeSummary(afterNode);
    result.push({
      id,
      label: summary.label,
      operator: summary.operator,
      status: "added",
      before: null,
      after: summary,
      fields: [],
      snapshotLines: snapshotLines(afterNode, "added"),
    });
  }
  return result;
}

function diffEdges(beforeEdges: JsonRecord[], afterEdges: JsonRecord[]): EdgeDiff[] {
  const describe = (edge: JsonRecord): EdgeDiff => {
    const source = String(edge.source);
    const target = String(edge.target);
    const label = typeof edge.label === "string" && edge.label !== "" ? edge.label : null;
    return {
      key: edgeIdentity(source, target, label),
      source,
      target,
      label,
      display: label ? `${source} → ${target} (${label})` : `${source} → ${target}`,
      status: "unchanged",
    };
  };
  const afterByKey = new Map<string, EdgeDiff>();
  for (const edge of afterEdges) {
    const row = describe(edge);
    afterByKey.set(row.key, row);
  }
  const seen = new Set<string>();
  const result: EdgeDiff[] = [];
  for (const edge of beforeEdges) {
    const row = describe(edge);
    seen.add(row.key);
    result.push({
      ...row,
      status: afterByKey.has(row.key) ? "unchanged" : "removed",
    });
  }
  for (const edge of afterEdges) {
    const row = describe(edge);
    if (seen.has(row.key)) continue;
    result.push({ ...row, status: "added" });
  }
  return result;
}

function schemaStatus(before: unknown, after: unknown, presentBefore: boolean, presentAfter: boolean): SchemaChangeStatus {
  if (!presentBefore) return "added";
  if (!presentAfter) return "removed";
  return canonicalJson(before) === canonicalJson(after) ? "unchanged" : "modified";
}

function diffVariables(beforeVariables: JsonRecord[], afterVariables: JsonRecord[]): VariableDiff[] {
  const beforeByName = new Map<string, unknown>();
  for (const variable of beforeVariables) beforeByName.set(String(variable.name), variable.value);
  const afterByName = new Map<string, unknown>();
  for (const variable of afterVariables) afterByName.set(String(variable.name), variable.value);

  const names: string[] = [];
  const seen = new Set<string>();
  for (const variable of beforeVariables) {
    const name = String(variable.name);
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  for (const variable of afterVariables) {
    const name = String(variable.name);
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }

  return names.map((name) => {
    const hasBefore = beforeByName.has(name);
    const hasAfter = afterByName.has(name);
    const before = hasBefore ? beforeByName.get(name) : undefined;
    const after = hasAfter ? afterByName.get(name) : undefined;
    const status = schemaStatus(before, after, hasBefore, hasAfter);
    const beforeRedaction = redactValue(before, name);
    const afterRedaction = redactValue(after, name);
    const masked = beforeRedaction.masked || afterRedaction.masked;
    const beforeText = hasBefore
      ? typeof beforeRedaction.value === "string"
        ? beforeRedaction.value
        : prettyJson(beforeRedaction.value)
      : null;
    const afterText = hasAfter
      ? typeof afterRedaction.value === "string"
        ? afterRedaction.value
        : prettyJson(afterRedaction.value)
      : null;
    let lines: DiffLine[];
    if (status === "unchanged") {
      lines = diffLines(beforeText, beforeText);
    } else if (masked && canonicalJson(beforeRedaction.value) === canonicalJson(afterRedaction.value)) {
      lines = redactedChangeLines();
    } else {
      lines = diffLines(beforeText, afterText);
    }
    return {
      name,
      status,
      before: beforeRedaction.value,
      after: afterRedaction.value,
      masked,
      lines,
    };
  });
}

function sanitizeInputField(field: JsonRecord, forceSensitive = false): JsonRecord {
  if (!forceSensitive && field.sensitive !== true) return field;
  if (field.default === undefined) return field;
  return { ...field, default: REDACTED };
}

function diffInputs(beforeNodes: JsonRecord[], afterNodes: JsonRecord[]): InputDiff[] {
  const collect = (nodes: JsonRecord[]): Map<string, JsonRecord> => {
    const map = new Map<string, JsonRecord>();
    for (const node of nodes) {
      if (!Array.isArray(node.inputs)) continue;
      for (const item of node.inputs) {
        if (!isRecord(item)) continue;
        const name = typeof item.name === "string" ? item.name : "";
        if (name === "" || map.has(name)) continue;
        map.set(name, item);
      }
    }
    return map;
  };
  const beforeMap = collect(beforeNodes);
  const afterMap = collect(afterNodes);
  const names = [...beforeMap.keys(), ...[...afterMap.keys()].filter((name) => !beforeMap.has(name))];

  return names.map((name) => {
    const beforeRaw = beforeMap.get(name);
    const afterRaw = afterMap.get(name);
    const status = schemaStatus(beforeRaw, afterRaw, beforeRaw !== undefined, afterRaw !== undefined);
    const defaultSensitive =
      beforeRaw?.sensitive === true || afterRaw?.sensitive === true;
    // If either snapshot marks the input sensitive, both raw defaults stay
    // hidden; a false -> true toggle must not leave the old default readable.
    const before = beforeRaw ? sanitizeInputField(beforeRaw, defaultSensitive) : null;
    const after = afterRaw ? sanitizeInputField(afterRaw, defaultSensitive) : null;
    let lines: DiffLine[] = [];
    const fields: FieldDiff[] = [];
    if (before && after && status === "modified") {
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      keys.delete("name");
      for (const key of [...keys].sort()) {
        const field =
          key === "default" && defaultSensitive
            ? buildFieldDiff(
                `inputs.${name}.default`,
                "default",
                beforeRaw?.default,
                afterRaw?.default,
                { sensitive: true },
              )
            : buildFieldDiff(
                `inputs.${name}.${key}`,
                key,
                before[key],
                after[key],
              );
        if (field) fields.push(field);
      }
      const maskedDefault = fields.find(
        (field) => field.path === `inputs.${name}.default` && field.masked,
      );
      if (maskedDefault) {
        // Mirror the field diff's redacted change marker on the input summary
        // lines so both views describe the hidden default the same way.
        lines = maskedDefault.lines.map((line) => ({
          ...line,
          text: `default: ${line.text}`,
        }));
      }
    }
    if (status === "added" && after) {
      lines = diffLines(null, prettyJson(after));
    } else if (status === "removed" && before) {
      lines = diffLines(prettyJson(before), null);
    } else if (status === "unchanged" && before) {
      lines = diffLines(prettyJson(before), prettyJson(before));
    }
    return { name, status, before, after, fields, lines };
  });
}

function diffTaskFields(before: JsonRecord, after: JsonRecord): FieldDiff[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const fields: FieldDiff[] = [];
  for (const key of [...keys].sort()) {
    const field = buildFieldDiff(
      `definition.${key}`,
      key,
      before[key],
      after[key],
    );
    if (field) fields.push(field);
  }
  return fields;
}

/**
 * Compare two Task definitions. The output order is deterministic: nodes and
 * edges follow the base snapshot first, then target-only entries in target
 * order; config and schema keys are alphabetical.
 */
export function diffDefinitions(before: unknown, after: unknown): VersionDiff {
  const left = readDefinition(before);
  const right = readDefinition(after);

  const nodes = diffNodes(left.nodes, right.nodes);
  const edges = diffEdges(left.edges, right.edges);
  const variables = diffVariables(left.variables, right.variables);
  const inputs = diffInputs(left.nodes, right.nodes);
  const taskFields = diffTaskFields(left.extras, right.extras);

  const added = nodes.filter((node) => node.status === "added").length;
  const removed = nodes.filter((node) => node.status === "removed").length;
  const modified = nodes.filter((node) => node.status === "modified").length;
  const unchanged = nodes.filter((node) => node.status === "unchanged").length;
  const addedEdges = edges.filter((edge) => edge.status === "added").length;
  const removedEdges = edges.filter((edge) => edge.status === "removed").length;
  const variableChanges = variables.filter((variable) => variable.status !== "unchanged").length;
  const inputChanges = inputs.filter((input) => input.status !== "unchanged").length;
  const taskFieldChanges = taskFields.length;
  const taskChanges = variableChanges + inputChanges + taskFieldChanges;
  const edgeChanges = addedEdges + removedEdges;

  return {
    identical: added + removed + modified + edgeChanges + taskChanges === 0,
    variables,
    inputs,
    taskFields,
    nodes,
    edges,
    summary: {
      added,
      removed,
      modified,
      unchanged,
      addedEdges,
      removedEdges,
      edgeChanges,
      variableChanges,
      inputChanges,
      taskFieldChanges,
      taskChanges,
    },
  };
}

export function definitionsIdentical(before: unknown, after: unknown): boolean {
  return diffDefinitions(before, after).identical;
}
