"use client";

import { useMemo, useState } from "react";
import {
  readProxy,
  readSsl,
  readTimeout,
  type ConnectionExtraKind,
} from "@/lib/connectionExtra";
import { clampPage, pageSlice } from "@/lib/pagination";
import { canonicalSqlDriver, driverLabel, initialDriver } from "@/lib/sqlDrivers";
import {
  LIST_PAGE_SIZE,
  type ConnectionFilter,
  type ConnectionKind,
  type ConnectionTab,
  type DataSourceRow,
  type HostRow,
  type HttpConnectionRow,
  type SmtpConnectionRow,
  type SmtpSecurity,
  type TeamOption,
  type UnifiedConnectionRow,
} from "@/components/connections/connectionTypes";

export function useListPage<T>(
  rows: T[],
  query: string,
  matches: (row: T, needle: string) => boolean,
) {
  const [page, setPage] = useState(1);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return rows;
    return rows.filter((row) => matches(row, needle));
  }, [matches, query, rows]);
  const safePage = clampPage(page, filtered.length, LIST_PAGE_SIZE);
  return {
    filtered,
    visible: pageSlice(filtered, safePage, LIST_PAGE_SIZE),
    page: safePage,
    setPage,
  };
}

export function includes(value: string, needle: string): boolean {
  return value.toLowerCase().includes(needle);
}

export const matchSource = (row: DataSourceRow, needle: string) =>
  includes(row.name, needle) || includes(row.jdbc_url ?? "", needle);

export const matchHost = (row: HostRow, needle: string) =>
  includes(row.name, needle) || includes(row.hostname, needle);

export const matchHttp = (row: HttpConnectionRow, needle: string) =>
  includes(row.name, needle) || includes(row.base_url, needle);

export const matchSmtp = (row: SmtpConnectionRow, needle: string) =>
  includes(row.name, needle) || includes(row.host, needle);

function sourceBadge(row: DataSourceRow): {
  label: string;
  color: UnifiedConnectionRow["badgeColor"];
} {
  const inferred = canonicalSqlDriver(row.driver) ?? canonicalSqlDriver(initialDriver(row.driver, row.jdbc_url));
  if (inferred === "postgresql") return { label: "PostgreSQL", color: "blue" };
  if (inferred === "oracle") return { label: "Oracle", color: "orange" };
  if (inferred === "mysql") return { label: "MySQL", color: "gold" };
  const label = driverLabel(row.driver);
  return { label: label === "—" ? "Data source" : label, color: "default" };
}

function accessLine(username: string | null, hasPassword: boolean, extra?: string): string {
  const user = username ? `User ${username}` : "No username";
  const auth = hasPassword ? "password stored" : "no password";
  return extra ? `${user} · ${auth} · ${extra}` : `${user} · ${auth}`;
}

export function smtpSecurityText(value: SmtpSecurity): string {
  switch (value) {
    case "starttls":
      return "STARTTLS";
    case "ssl":
      return "SSL/TLS";
    case "none":
      return "No TLS";
    default: {
      const unexpected: never = value;
      return unexpected;
    }
  }
}

export function buildUnifiedConnections(
  sources: DataSourceRow[],
  hosts: HostRow[],
  httpConnections: HttpConnectionRow[],
  smtpConnections: SmtpConnectionRow[],
): UnifiedConnectionRow[] {
  const rows: UnifiedConnectionRow[] = [
    ...sources.map((row): UnifiedConnectionRow => {
      const badge = sourceBadge(row);
      const target = row.jdbc_url ?? "No JDBC URL";
      const scope = scopeLabel(row);
      return {
        key: `source:${row.id}`,
        kind: "source",
        id: row.id,
        name: row.name,
        badgeLabel: badge.label,
        badgeColor: badge.color,
        target,
        secondary: accessLine(row.username, row.has_password),
        team_id: row.team_id,
        team_name: row.team_name,
        searchText: [row.name, target, badge.label, "data source", scope, row.username ?? ""]
          .join(" ")
          .toLowerCase(),
        raw: row,
      };
    }),
    ...hosts.map((row): UnifiedConnectionRow => {
      const target = `${row.hostname}:${row.port}`;
      const scope = scopeLabel(row);
      const auth = [
        row.username ? `User ${row.username}` : "No username",
        row.has_password ? "password stored" : null,
        row.has_private_key ? "key stored" : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        key: `host:${row.id}`,
        kind: "host",
        id: row.id,
        name: row.name,
        badgeLabel: "SSH",
        badgeColor: "default",
        target,
        secondary: auth,
        team_id: row.team_id,
        team_name: row.team_name,
        searchText: [row.name, target, "ssh", "host", scope, row.username ?? ""]
          .join(" ")
          .toLowerCase(),
        raw: row,
      };
    }),
    ...httpConnections.map((row): UnifiedConnectionRow => {
      const scope = scopeLabel(row);
      return {
        key: `http:${row.id}`,
        kind: "http",
        id: row.id,
        name: row.name,
        badgeLabel: "HTTP",
        badgeColor: "green",
        target: row.base_url,
        secondary: accessLine(row.username, row.has_password),
        team_id: row.team_id,
        team_name: row.team_name,
        searchText: [row.name, row.base_url, "http", scope, row.username ?? ""]
          .join(" ")
          .toLowerCase(),
        raw: row,
      };
    }),
    ...smtpConnections.map((row): UnifiedConnectionRow => {
      const target = `${row.host}:${row.port}`;
      const scope = scopeLabel(row);
      return {
        key: `smtp:${row.id}`,
        kind: "smtp",
        id: row.id,
        name: row.name,
        badgeLabel: "SMTP",
        badgeColor: "volcano",
        target,
        secondary: `From ${row.from_address} · ${smtpSecurityText(row.security)}`,
        team_id: row.team_id,
        team_name: row.team_name,
        searchText: [row.name, target, "smtp", scope, row.from_address, row.username ?? ""]
          .join(" ")
          .toLowerCase(),
        raw: row,
      };
    }),
  ];
  return rows.sort((left, right) => {
    const nameOrder = left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    if (nameOrder !== 0) return nameOrder;
    if (left.kind !== right.kind) return left.kind.localeCompare(right.kind);
    return left.id - right.id;
  });
}

export function matchesConnectionFilter(
  row: Pick<UnifiedConnectionRow, "kind">,
  filter: ConnectionFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "sources":
      return row.kind === "source";
    case "hosts":
      return row.kind === "host";
    case "http":
      return row.kind === "http";
    case "smtp":
      return row.kind === "smtp";
    default: {
      const unexpected: never = filter;
      return unexpected;
    }
  }
}

export function matchesUnifiedConnection(row: UnifiedConnectionRow, needle: string): boolean {
  return row.searchText.includes(needle);
}

export function sheetTitle(kind: ConnectionKind | null, editing: boolean): string {
  if (kind === null) return "";
  switch (kind) {
    case "source":
      return editing ? "Edit data source" : "New data source";
    case "host":
      return editing ? "Edit host" : "New host";
    case "http":
      return editing ? "Edit HTTP connection" : "New HTTP connection";
    case "smtp":
      return editing ? "Edit SMTP connection" : "New SMTP connection";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function createLabel(tab: ConnectionTab): string {
  switch (tab) {
    case "sources":
      return "New data source";
    case "hosts":
      return "New host";
    case "http":
      return "New HTTP connection";
    case "smtp":
      return "New SMTP connection";
    default: {
      const unexpected: never = tab;
      return unexpected;
    }
  }
}

export function parseSources(body: unknown): DataSourceRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: DataSourceRow[] = [];
  for (const item of body) {
    const row = readSource(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

export function parseHttpConnections(body: unknown): HttpConnectionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: HttpConnectionRow[] = [];
  for (const item of body) {
    const row = readHttpConnection(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

export function readHttpConnection(item: unknown): HttpConnectionRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.name !== "string" ||
    typeof row.base_url !== "string" ||
    typeof row.has_password !== "boolean"
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    base_url: row.base_url,
    username: optionalString(row.username),
    has_password: row.has_password,
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
    team_id: optionalCount(row.team_id),
    team_name: optionalString(row.team_name),
  };
}

export function connectionPath(kind: ConnectionKind, id: number): string {
  switch (kind) {
    case "source":
      return `/data-sources/${id}`;
    case "host":
      return `/hosts/${id}`;
    case "http":
      return `/http-connections/${id}`;
    case "smtp":
      return `/smtp-connections/${id}`;
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function draftTestPath(kind: ConnectionKind): string {
  switch (kind) {
    case "source":
      return "/data-sources/test";
    case "host":
      return "/hosts/test";
    case "http":
      return "/http-connections/test";
    case "smtp":
      return "/smtp-connections/test";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function connectionLabel(kind: ConnectionKind): string {
  switch (kind) {
    case "source":
      return "data source";
    case "host":
      return "host";
    case "http":
      return "HTTP connection";
    case "smtp":
      return "SMTP connection";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function connectionTitle(kind: ConnectionKind): string {
  switch (kind) {
    case "source":
      return "Data source";
    case "host":
      return "Host";
    case "http":
      return "HTTP connection";
    case "smtp":
      return "SMTP connection";
    default: {
      const unexpected: never = kind;
      return unexpected;
    }
  }
}

export function parseSmtpConnections(body: unknown): SmtpConnectionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: SmtpConnectionRow[] = [];
  for (const item of body) {
    const row = readSmtpConnection(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

export function readSmtpConnection(item: unknown): SmtpConnectionRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  const security = smtpSecurity(row.security);
  if (
    typeof row.id !== "number" ||
    typeof row.name !== "string" ||
    typeof row.host !== "string" ||
    typeof row.port !== "number" ||
    security === null ||
    typeof row.has_password !== "boolean" ||
    typeof row.from_address !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    security,
    username: optionalString(row.username),
    has_password: row.has_password,
    from_address: row.from_address,
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
    team_id: optionalCount(row.team_id),
    team_name: optionalString(row.team_name),
  };
}

export function smtpSecurity(value: unknown): SmtpSecurity | null {
  if (value === "starttls" || value === "ssl" || value === "none") return value;
  return null;
}

export function parseHosts(body: unknown): HostRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: HostRow[] = [];
  for (const item of body) {
    const row = readHost(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

export function readSource(item: unknown): DataSourceRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.name !== "string") return null;
  return {
    id: row.id,
    name: row.name,
    jdbc_url: optionalString(row.jdbc_url),
    driver: optionalString(row.driver),
    username: optionalString(row.username),
    has_password: row.has_password === true,
    extra: readExtra(row.extra),
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
    team_id: optionalCount(row.team_id),
    team_name: optionalString(row.team_name),
  };
}

export function readHost(item: unknown): HostRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.name !== "string" ||
    typeof row.hostname !== "string" ||
    typeof row.port !== "number"
  ) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    port: row.port,
    username: optionalString(row.username),
    has_password: row.has_password === true,
    has_private_key: row.has_private_key === true,
    extra: readExtra(row.extra),
    max_concurrency: optionalCount(row.max_concurrency),
    max_concurrency_default: optionalCount(row.max_concurrency_default),
    team_id: optionalCount(row.team_id),
    team_name: optionalString(row.team_name),
  };
}

export function readExtra(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function extraSummary(extra: Record<string, unknown>, kind: ConnectionExtraKind): string {
  const keys = Object.keys(extra);
  if (keys.length === 0) return "Default";
  const parts: string[] = [];
  const timeout = readTimeout(extra);
  if (timeout !== null) parts.push(`${timeout}s timeout`);
  const ssl = readSsl(extra);
  switch (ssl) {
    case "on":
      parts.push("SSL on");
      break;
    case "off":
      parts.push("SSL off");
      break;
    case "default":
      break;
    case null:
      parts.push("SSL set");
      break;
    default: {
      const unexpected: never = ssl;
      return unexpected;
    }
  }
  if (readProxy(kind, extra) || hasStoredProxy(extra)) parts.push("proxy");
  const known = new Set(["connect_timeout", "timeout", "ssl", "proxy", "proxy_jump"]);
  const rest = keys.filter((key) => !known.has(key)).length;
  if (rest > 0) {
    parts.push(parts.length === 0 ? `${rest} ${rest === 1 ? "field" : "fields"}` : `+${rest}`);
  }
  return parts.length > 0 ? parts.join(", ") : "Default";
}

export function hasStoredProxy(extra: Record<string, unknown>): boolean {
  return "proxy" in extra || "proxy_jump" in extra;
}

export function optionalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

export function validSeatLimit(value: number | null): boolean {
  return value === null || (Number.isInteger(value) && value >= 1);
}

export function seatLimitLabel(row: { max_concurrency: number | null; max_concurrency_default: number | null }) {
  if (row.max_concurrency !== null) return String(row.max_concurrency);
  return row.max_concurrency_default !== null ? `Default ${row.max_concurrency_default}` : "Default";
}

export function scopeLabel(row: { team_id: number | null; team_name: string | null }): string {
  if (row.team_id === null) return "Global";
  return row.team_name ?? `Team #${row.team_id}`;
}

export function teamScopeHint(value: number | null, error: string | null): string {
  if (!error) {
    return "Global connections are visible to every editor. A team-scoped connection is visible only to members of that team.";
  }
  return value !== null
    ? `Teams could not be loaded (${error}). You can keep the current team or switch to Global.`
    : `Teams could not be loaded (${error}). Only Global is available.`;
}

export function readTeamOptions(body: unknown): TeamOption[] {
  if (!Array.isArray(body)) return [];
  const teams: TeamOption[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id === "number" && typeof row.name === "string" && row.name.length > 0) {
      teams.push({ id: row.id, name: row.name });
    }
  }
  return teams;
}

export function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function referencedTaskMessage(detail: unknown): string | null {
  if (!detail || typeof detail !== "object" || !("tasks" in detail)) return null;
  const tasks = (detail as { tasks: unknown }).tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const labels: string[] = [];
  for (const item of tasks) {
    if (!item || typeof item !== "object") return null;
    const row = item as { id?: unknown; name?: unknown };
    if (typeof row.id !== "number" || typeof row.name !== "string" || row.name.length === 0) {
      return null;
    }
    labels.push(`${row.name} (${row.id})`);
  }
  return `Still referenced by tasks, so it cannot be deleted: ${labels.join(", ")}`;
}

export function alertReferenceMessage(detail: unknown): string | null {
  if (!detail || typeof detail !== "object" || !("reference_count" in detail)) return null;
  const record = detail as { reference_count?: unknown; tasks?: unknown };
  if (typeof record.reference_count !== "number" || !Array.isArray(record.tasks)) return null;
  const labels: string[] = [];
  for (const item of record.tasks) {
    if (!item || typeof item !== "object") return null;
    const row = item as { id?: unknown; name?: unknown };
    if (typeof row.id !== "number" || typeof row.name !== "string" || row.name.length === 0) {
      return null;
    }
    labels.push(`${row.name} (${row.id})`);
  }
  const count = record.reference_count;
  return `Still used by active failure alerts on ${count} task${
    count === 1 ? "" : "s"
  }: ${labels.join(", ")}. Disable or change those alerts before deleting it.`;
}

export function probeError(error: string): string {
  if (error === "host has no password or private key") return "This host has no password or private key";
  if (error === "connection timed out") return "Connection timed out";
  if (error === "ssh is not available") return "ssh is not available on this machine";
  if (error === "ssh connection failed" || error === "connection failed") return "Connection failed";
  return error;
}

export function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    const alertBlocked = alertReferenceMessage(detail);
    if (alertBlocked) return alertBlocked;
    const blocked = referencedTaskMessage(detail);
    if (blocked) return blocked;
    if (detail && typeof detail === "object" && "message" in detail) {
      const message = (detail as { message: unknown }).message;
      if (typeof message === "string" && message.length > 0) return message;
    }
    if (typeof detail === "string" && detail.length > 0) {
      if (detail.includes("jdbc:<subprotocol>")) return "JDBC URL must look like jdbc:<subprotocol>:<address>";
      return detail;
    }
    if (Array.isArray(detail)) {
      const first = detail[0];
      if (first && typeof first === "object" && "msg" in first && typeof first.msg === "string") {
        const msg = first.msg.replace(/^Value error,\s*/, "");
        if (msg.includes("jdbc:<subprotocol>")) return "JDBC URL must look like jdbc:<subprotocol>:<address>";
        return msg;
      }
    }
  }
  return `Request failed (${status})`;
}
