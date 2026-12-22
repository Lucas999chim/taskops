"use client";

import { apiFetch } from "@/lib/api";
import { useEffect, useMemo, useState } from "react";

import { OPERATORS, operatorLabel } from "@/lib/dagDefinition";
import contract from "@/lib/operatorCatalogContract.json";
import type { ConnectionLists, NamedConnection } from "@/lib/connectionCatalog";

/** Parameter types the backend plugin manifest accepts. */
export const PARAM_TYPES = [
  "string",
  "text",
  "number",
  "boolean",
  "select",
  "connection",
] as const;

export type ParamType = (typeof PARAM_TYPES)[number];

/** Connection kinds the backend resolves for a `connection` parameter. */
export const CONNECTION_KINDS = [
  "data_source",
  "host",
  "http_connection",
  "smtp_connection",
] as const;

export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export type OperatorParam = {
  name: string;
  label: string;
  type: ParamType;
  required: boolean;
  default: unknown;
  options: readonly unknown[];
  connectionKind: ConnectionKind | null;
  templateable: boolean;
  description: string;
};

export type OperatorCatalogEntry = {
  id: string;
  label: string;
  category: string;
  description: string;
  /** Lucide icon name chosen by the plugin manifest. Empty for built-ins. */
  icon: string;
  kind: "standard" | "branch" | "sensor";
  builtin: boolean;
  params: readonly OperatorParam[];
};

export type OperatorCatalog = {
  operators: readonly OperatorCatalogEntry[];
  errors: readonly { file: string; error: string }[];
};

export type OperatorCatalogStatus = "loading" | "ready" | "failed";

export type OperatorCatalogState = {
  entries: readonly OperatorCatalogEntry[];
  byId: ReadonlyMap<string, OperatorCatalogEntry>;
  status: OperatorCatalogStatus;
  failed: boolean;
};

const OPERATOR_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Categories in display order; unknown categories follow alphabetically. */
const CATEGORY_ORDER = [
  "Code",
  "Command",
  "Database",
  "Files",
  "Network",
  "Remote",
  "Control",
  "Messaging",
  "Sensor",
  "Examples",
  "Custom",
];

const BUILTIN_ICONS: Record<string, string> = {
  bash: "Terminal",
  python: "Code",
  python_branch: "GitFork",
  python_sensor: "Radar",
  ssh: "Server",
  sql_execute: "Database",
  sql_check: "ShieldCheck",
  sql_branch: "GitBranch",
  sql_export: "FileText",
  file_import: "FileSpreadsheet",
  file_compress: "FileArchive",
  timedelta: "Clock",
  branch: "GitBranch",
  short_circuit: "Scissors",
  empty: "Circle",
  http: "Globe",
  http_sensor: "Rss",
  sftp: "Upload",
  sftp_sensor: "Radar",
  sql_sensor: "ShieldCheck",
  external_task_sensor: "Workflow",
  trigger_task: "Play",
  send_email: "Mail",
};

function fallbackKind(kind: string): "standard" | "branch" | "sensor" {
  if (kind === "branch" || kind === "sensor") return kind;
  return "standard";
}

/**
 * The built-in catalogue used while the backend catalog loads and whenever it
 * cannot be read. Categories, kinds, descriptions and parameter schemas come
 * from the committed backend contract snapshot, so the offline fallback cannot
 * drift from `/operators/catalog`; only icons and display labels stay local.
 */
export function fallbackOperatorEntries(): OperatorCatalogEntry[] {
  const byId = new Map(contract.operators.map((operator) => [operator.id, operator]));
  const entries: OperatorCatalogEntry[] = [];
  for (const id of OPERATORS) {
    const operator = byId.get(id);
    if (!operator) continue;
    entries.push({
      id: operator.id,
      label: operatorLabel(operator.id),
      category: operator.category,
      description: operator.description,
      icon: BUILTIN_ICONS[operator.id] ?? "",
      kind: fallbackKind(operator.kind),
      builtin: true,
      params: operator.params
        .map(readParam)
        .filter((param): param is OperatorParam => param !== null),
    });
  }
  return entries;
}

function readParam(raw: unknown): OperatorParam | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (!PARAM_NAME.test(name)) return null;
  const type = typeof item.type === "string" ? item.type : "string";
  if (!isParamType(type)) return null;
  const label =
    typeof item.label === "string" && item.label.trim() !== ""
      ? item.label.trim()
      : name.replace(/_/g, " ");
  const connectionKind =
    type === "connection" && isConnectionKind(item.connection_kind)
      ? item.connection_kind
      : null;
  return {
    name,
    label,
    type,
    required: item.required === true,
    default: item.default ?? null,
    options: Array.isArray(item.options) ? item.options : [],
    connectionKind,
    templateable:
      typeof item.templateable === "boolean"
        ? item.templateable
        : type === "string" || type === "text",
    description: typeof item.description === "string" ? item.description : "",
  };
}

function readEntry(raw: unknown): OperatorCatalogEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  // `start` is the reserved control node, never a plugin.
  if (!OPERATOR_ID.test(id) || id === "start") return null;
  const labelSource =
    typeof item.label === "string"
      ? item.label
      : typeof item.name === "string"
        ? item.name
        : id;
  const label = labelSource.trim() || id;
  const params = Array.isArray(item.params)
    ? item.params
        .map(readParam)
        .filter((param): param is OperatorParam => param !== null)
    : [];
  return {
    id,
    label,
    category:
      typeof item.category === "string" && item.category.trim() !== ""
        ? item.category.trim()
        : "Custom",
    description: typeof item.description === "string" ? item.description : "",
    icon: typeof item.icon === "string" ? item.icon : "",
    kind:
      item.kind === "branch" || item.kind === "sensor"
        ? item.kind
        : "standard",
    builtin: item.builtin === true,
    params,
  };
}

/** Tolerant parser for `GET /operators/catalog`. Returns null on a bad envelope. */
export function readOperatorCatalog(body: unknown): OperatorCatalog | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.operators)) return null;
  const operators: OperatorCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const raw of record.operators) {
    const entry = readEntry(raw);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    operators.push(entry);
  }
  const errors: { file: string; error: string }[] = [];
  if (Array.isArray(record.errors)) {
    for (const raw of record.errors) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as Record<string, unknown>;
      if (typeof row.file !== "string" || typeof row.error !== "string") continue;
      errors.push({ file: row.file, error: row.error });
    }
  }
  return { operators, errors };
}

/**
 * Merge backend entries with any built-in the response omitted.
 *
 * The backend label wins for a built-in the API returned; the local fallback
 * is only used for entries the response did not include, and a contract test
 * keeps that fallback identical to the backend labels.
 */
export function mergeOperatorEntries(
  entries: readonly OperatorCatalogEntry[],
): OperatorCatalogEntry[] {
  const merged = [...entries];
  const seen = new Set(merged.map((entry) => entry.id));
  for (const entry of fallbackOperatorEntries()) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

/** Case-insensitive search across operator label, id, category and description. */
export function filterOperatorEntries(
  entries: readonly OperatorCatalogEntry[],
  query: string,
): OperatorCatalogEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) =>
    [entry.label, entry.id, entry.category, entry.description].some((value) =>
      (value ?? "").toLowerCase().includes(needle),
    ),
  );
}

export function groupOperators(
  entries: readonly OperatorCatalogEntry[],
): { title: string; operators: OperatorCatalogEntry[] }[] {
  const groups = new Map<string, OperatorCatalogEntry[]>();
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const title = entry.category || "Custom";
    const bucket = groups.get(title);
    if (bucket) bucket.push(entry);
    else groups.set(title, [entry]);
  }
  const rank = (title: string) => {
    const index = CATEGORY_ORDER.indexOf(title);
    return index === -1 ? CATEGORY_ORDER.length : index;
  };
  return [...groups.entries()]
    .sort(([left], [right]) => {
      const byRank = rank(left) - rank(right);
      return byRank !== 0 ? byRank : left.localeCompare(right);
    })
    .map(([title, operators]) => ({ title, operators }));
}

/** Default config for a fresh plugin node: only defaults the manifest states. */
export function initialConfigFromParams(
  params: readonly OperatorParam[],
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const param of params) {
    if (param.default === null || param.default === undefined) continue;
    config[param.name] = param.default;
  }
  return config;
}

export function configValue(config: Record<string, unknown>, param: OperatorParam): unknown {
  return Object.prototype.hasOwnProperty.call(config, param.name)
    ? config[param.name]
    : param.default;
}

export function connectionRowsForKind(
  connections: ConnectionLists,
  kind: ConnectionKind | null,
): { rows: readonly NamedConnection[]; failed: boolean; loading: boolean } | null {
  switch (kind) {
    case "data_source":
      return {
        rows: connections.sources,
        failed: connections.sourcesFailed,
        loading: connections.sourcesLoading,
      };
    case "host":
      return {
        rows: connections.hosts,
        failed: connections.hostsFailed,
        loading: connections.hostsLoading,
      };
    case "http_connection":
      return {
        rows: connections.http,
        failed: connections.httpFailed,
        loading: connections.httpLoading,
      };
    case "smtp_connection":
      return {
        rows: connections.smtp,
        failed: connections.smtpFailed,
        loading: connections.smtpLoading,
      };
    case null:
      return null;
  }
}

export function knownOperatorIds(entries: readonly OperatorCatalogEntry[]): Set<string> {
  return new Set(["start", ...entries.map((entry) => entry.id)]);
}

export function operatorFilterOptions(
  entries: readonly OperatorCatalogEntry[],
  current = "",
): { label: string; value: string }[] {
  const options = [
    { label: "All operators", value: "" },
    { label: "Start", value: "start" },
    ...[...entries]
      .sort((left, right) => left.label.localeCompare(right.label))
      .map((entry) => ({ label: entry.label, value: entry.id })),
  ];
  if (current && !options.some((option) => option.value === current)) {
    options.push({ label: `${current} (unavailable)`, value: current });
  }
  return options;
}

export function isParamType(value: string): value is ParamType {
  return (PARAM_TYPES as readonly string[]).includes(value);
}

export function isConnectionKind(value: unknown): value is ConnectionKind {
  return typeof value === "string" && (CONNECTION_KINDS as readonly string[]).includes(value);
}

type CatalogLoad = { entries: OperatorCatalogEntry[]; failed: boolean };

const CATALOG_TTL_MS = 30_000;

let cached: CatalogLoad | null = null;
let cachedAt = 0;
let inflight: Promise<CatalogLoad> | null = null;

async function loadOperatorCatalog(): Promise<CatalogLoad> {
  try {
    const response = await apiFetch("/operators/catalog");
    const body: unknown = await response.json().catch(() => null);
    const parsed = response.ok ? readOperatorCatalog(body) : null;
    if (!parsed) {
      return { entries: fallbackOperatorEntries(), failed: true };
    }
    return { entries: mergeOperatorEntries(parsed.operators), failed: false };
  } catch {
    return { entries: fallbackOperatorEntries(), failed: true };
  }
}

export function requestOperatorCatalog(): Promise<CatalogLoad> {
  if (cached && Date.now() - cachedAt < CATALOG_TTL_MS) {
    return Promise.resolve(cached);
  }
  if (!inflight) {
    inflight = loadOperatorCatalog().then((result) => {
      // Cache a success briefly so several mounted views share one request,
      // but revalidate soon; a failed load always retries on the next mount.
      cached = result.failed ? null : result;
      cachedAt = result.failed ? 0 : Date.now();
      inflight = null;
      return result;
    });
  }
  return inflight;
}

/** Test seam: clear the module-level cache between cases. */
export function resetOperatorCatalogCache(): void {
  cached = null;
  cachedAt = 0;
  inflight = null;
}

export function useOperatorCatalog(enabled = true): OperatorCatalogState {
  const [load, setLoad] = useState<CatalogLoad>(() => ({
    entries: fallbackOperatorEntries(),
    failed: false,
  }));
  const [status, setStatus] = useState<OperatorCatalogStatus>("loading");

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    void requestOperatorCatalog().then((result) => {
      if (stopped) return;
      setLoad(result);
      setStatus(result.failed ? "failed" : "ready");
    });
    return () => {
      stopped = true;
    };
  }, [enabled]);

  const byId = useMemo(
    () => new Map(load.entries.map((entry) => [entry.id, entry])),
    [load.entries],
  );

  return { entries: load.entries, byId, status, failed: load.failed };
}
