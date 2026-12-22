import { matchingConnection, type NamedConnection } from "@/lib/connectionCatalog";
import type { DagNode, OperatorConfig } from "@/lib/dagDefinition";
import type { OperatorCatalogEntry, OperatorParam } from "@/lib/operatorCatalog";

export type NodeSummaryConnections = {
  sources?: readonly NamedConnection[];
  hosts?: readonly NamedConnection[];
  http?: readonly NamedConnection[];
  smtp?: readonly NamedConnection[];
};

type SummaryEntry = Pick<OperatorCatalogEntry, "category" | "params">;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstLine(value: unknown): string {
  if (typeof value !== "string") return "";
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function formatSeconds(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
  const total = Math.floor(value);
  if (total >= 3600 && total % 3600 === 0) return `${total / 3600}h`;
  if (total >= 60 && total % 60 === 0) return `${total / 60}m`;
  if (total >= 60) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${total}s`;
}

function intervalLabel(value: unknown): string {
  const seconds =
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 30;
  const formatted = formatSeconds(seconds);
  return formatted ? `Every ${formatted}` : "";
}

function connectionName(saved: unknown, rows?: readonly NamedConnection[]): string {
  const value = text(saved);
  if (!value) return "";
  const match = rows ? matchingConnection(value, rows) : null;
  return match ? match.name : value;
}

function branchSummary(config: OperatorConfig): string {
  const leftNode = text(config.left_node);
  const leftField = text(config.left_field);
  if (!leftNode || !leftField) return "";
  const op = text(config.op) || "==";
  const kind =
    config.right_kind === "number" || config.right_kind === "string" || config.right_kind === "bool"
      ? config.right_kind
      : typeof config.right === "boolean"
        ? "bool"
        : typeof config.right === "number"
          ? "number"
          : "string";
  let right = "";
  if (kind === "number") {
    right = typeof config.right === "number" && Number.isFinite(config.right) ? String(config.right) : "";
  } else if (kind === "bool") {
    right = config.right === true ? "true" : "false";
  } else if (typeof config.right === "string") {
    right = JSON.stringify(config.right);
  }
  return `${leftNode}.${leftField} ${op} ${right}`.trim();
}

function shortCircuitSummary(
  config: OperatorConfig,
  connections: NodeSummaryConnections,
): string {
  const mode = config.mode === "template" || config.mode === "sql" ? config.mode : "xcom";
  if (mode === "sql") {
    return connectionName(config.data_source, connections.sources) || "SQL condition";
  }
  const comparator = text(config.comparator) || "truthy";
  if (mode === "template") {
    const template = firstLine(config.template);
    if (!template) return "";
    if (comparator === "equals" || comparator === "not_equals") {
      return `${template} ${comparator} ${text(config.value)}`.trim();
    }
    return `${template} · ${comparator}`;
  }
  const upstream = text(config.upstream_node_id);
  const key = text(config.key);
  if (!upstream || !key) return upstream || key;
  if (comparator === "truthy" || comparator === "contains") {
    return comparator === "contains"
      ? `${upstream}.${key} contains ${text(config.value)}`.trim()
      : `${upstream}.${key} is truthy`;
  }
  return `${upstream}.${key} ${comparator} ${text(config.value)}`.trim();
}

function firstRecipient(value: unknown): string {
  const raw = text(value);
  if (!raw) return "";
  const token = raw
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .find(Boolean);
  if (!token) return "";
  const start = token.indexOf("<");
  const end = token.indexOf(">", start + 1);
  if (start >= 0 && end > start) return token.slice(start + 1, end).trim();
  return token;
}

function pluginParamValue(
  param: OperatorParam,
  config: OperatorConfig,
  connections: NodeSummaryConnections,
): string {
  const raw = Object.prototype.hasOwnProperty.call(config, param.name)
    ? config[param.name]
    : param.default;
  if (param.type === "connection") {
    if (param.connectionKind === "data_source") return connectionName(raw, connections.sources);
    if (param.connectionKind === "host") return connectionName(raw, connections.hosts);
    if (param.connectionKind === "http_connection") return connectionName(raw, connections.http);
    if (param.connectionKind === "smtp_connection") return connectionName(raw, connections.smtp);
    return text(raw);
  }
  if (typeof raw === "string") return firstLine(raw);
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw === "boolean" && raw) return "true";
  return "";
}

function pluginSummary(
  config: OperatorConfig,
  connections: NodeSummaryConnections,
  entry?: SummaryEntry | null,
): string {
  if (entry) {
    for (const param of entry.params) {
      const value = pluginParamValue(param, config, connections);
      if (value) return value;
    }
    return `Plugin · ${entry.category || "Custom"}`;
  }
  for (const [key, raw] of Object.entries(config)) {
    if (
      key === "timeout_seconds" ||
      key === "max_retries" ||
      key === "retry_delay_seconds" ||
      key === "retry_exponential_backoff" ||
      key === "env"
    ) {
      continue;
    }
    if (typeof raw === "string") {
      const value = firstLine(raw);
      if (value) return value;
    } else if (typeof raw === "number" && Number.isFinite(raw)) {
      return String(raw);
    }
  }
  return "";
}

/**
 * A compact single-line configuration summary for a canvas node subtitle.
 * Pure presentation only: it never mutates the node or its serialized config.
 * Unconfigured or unsummarizable nodes return "" so the caller can fall back
 * to the operator type name.
 */
export function nodeSummary(
  node: Pick<DagNode, "operator" | "config">,
  connections: NodeSummaryConnections = {},
  entry?: SummaryEntry | null,
): string {
  const operator = node.operator;
  const config: OperatorConfig = node.config ?? {};
  switch (operator) {
    case "start":
    case "empty":
      return "";
    case "sql_execute":
    case "sql_check":
    case "sql_branch":
    case "sql_export":
      return connectionName(config.data_source, connections.sources);
    case "file_import": {
      const target = text(config.target_table);
      if (target) return target;
      return connectionName(config.data_source, connections.sources);
    }
    case "file_compress": {
      const action = config.action === "extract" ? "Extract" : "Compress";
      const format = config.format === "gzip" ? "GZIP" : "ZIP";
      const target = text(config.output_path);
      return target ? `${action} ${format} · ${target}` : `${action} ${format}`;
    }
    case "sql_sensor":
      return (
        connectionName(config.data_source, connections.sources) ||
        intervalLabel(config.poke_interval_seconds)
      );
    case "ssh":
      return connectionName(config.host, connections.hosts);
    case "sftp": {
      const host = connectionName(config.host, connections.hosts);
      if (!host) return "";
      const direction =
        config.direction === "get" ? "Download" : config.direction === "put" ? "Upload" : "";
      return direction ? `${direction} · ${host}` : host;
    }
    case "sftp_sensor": {
      const host = connectionName(config.host, connections.hosts);
      if (host) return host;
      const pattern = text(config.match_pattern);
      return pattern || intervalLabel(config.poke_interval_seconds);
    }
    case "http": {
      const method = (text(config.method) || "GET").toUpperCase();
      const path = text(config.path);
      if (path) return `${method} ${path}`;
      return connectionName(config.http_connection, connections.http);
    }
    case "http_sensor": {
      const method = (text(config.method) || "GET").toUpperCase();
      const path = text(config.path);
      if (path) return `${method} ${path}`;
      return (
        connectionName(config.http_connection, connections.http) ||
        intervalLabel(config.poke_interval_seconds)
      );
    }
    case "send_email": {
      const smtp = connectionName(config.smtp_connection, connections.smtp);
      if (smtp) return smtp;
      return firstRecipient(config.to);
    }
    case "timedelta": {
      const mode = config.mode ?? "duration";
      if (mode === "duration") {
        const seconds = formatSeconds(config.seconds);
        return seconds ? `Wait ${seconds}` : "";
      }
      if (mode === "relative_schedule") {
        const offset = formatSeconds(config.offset_seconds);
        return offset ? `Schedule +${offset}` : "";
      }
      if (mode === "target_time") {
        const target = text(config.target_time);
        return target ? `Until ${target}` : "";
      }
      return "";
    }
    case "bash":
      return firstLine(config.command);
    case "python":
    case "python_branch":
      if (config.mode === "file") {
        const script = text(config.script);
        return script ? baseName(script) : "";
      }
      return firstLine(config.code);
    case "python_sensor":
      return firstLine(config.code) || intervalLabel(config.poke_interval_seconds);
    case "branch":
      return branchSummary(config);
    case "short_circuit":
      return shortCircuitSummary(config, connections);
    case "external_task_sensor": {
      const target = text(config.external_dag_id);
      if (!target) return "";
      const nodeId = text(config.external_node_id);
      return nodeId ? `Task ${target}.${nodeId}` : `Task ${target}`;
    }
    case "trigger_task": {
      const target = text(config.target_dag_id);
      if (!target) return "";
      return config.wait_for_completion === false
        ? `Task ${target} · fire and forget`
        : `Task ${target} · wait`;
    }
    default:
      // Unknown/custom operators: missing plugins are labeled by OperatorNode
      // before asking for a summary; configured plugins may show their first
      // filled parameter or category.
      return pluginSummary(config, connections, entry);
  }
}
