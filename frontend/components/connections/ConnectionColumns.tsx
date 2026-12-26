"use client";

import { Loader2 } from "lucide-react";
import { Button, Tag } from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import { driverLabel } from "@/lib/sqlDrivers";
import {
  extraSummary,
  scopeLabel,
  seatLimitLabel,
} from "@/components/connections/connectionHelpers";
import {
  IDLE_PROBE,
  type ConnectionKind,
  type DataSourceRow,
  type HostRow,
  type HttpConnectionRow,
  type ProbeState,
  type SmtpConnectionRow,
  type SmtpSecurity,
  type UnifiedConnectionRow,
} from "@/components/connections/connectionTypes";

export function unifiedConnectionColumns(
  onTest: (row: UnifiedConnectionRow) => void,
  onEdit: (row: UnifiedConnectionRow) => void,
  onDelete: (row: UnifiedConnectionRow) => void,
  testingKey: string | null,
  probes: Record<string, ProbeState>,
): TableColumnsType<UnifiedConnectionRow> {
  return [
    {
      title: "Name",
      dataIndex: "name",
      render: (_value: string, row) => nameCell(row.name, [row.secondary]),
    },
    {
      title: "Type",
      key: "type",
      width: 120,
      render: (_value: unknown, row) => <Tag color={row.badgeColor}>{row.badgeLabel}</Tag>,
    },
    {
      title: "Target",
      dataIndex: "target",
      render: (value: string) => (
        <span
          className="block max-w-[26rem] truncate font-mono text-xs text-fg-secondary"
          title={value}
        >
          {value}
        </span>
      ),
    },
    {
      title: "Scope",
      key: "scope",
      width: 130,
      render: (_value: unknown, row) => scopeCell(row),
    },
    {
      title: "Status",
      key: "status",
      width: 160,
      render: (_value: unknown, row) => <ProbeBadge probe={probes[row.key] ?? IDLE_PROBE} />,
    },
    {
      title: "Actions",
      key: "actions",
      width: 168,
      render: (_value: unknown, row) => (
        <span style={{ display: "inline-flex", gap: 12 }}>
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={testingKey === row.key}
            onClick={() => onTest(row)}
          >
            Test
          </Button>
          <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => onEdit(row)}>
            Edit
          </Button>
          <Button
            type="link"
            danger
            size="small"
            style={{ paddingInline: 0 }}
            onClick={() => onDelete(row)}
          >
            Delete
          </Button>
        </span>
      ),
    },
  ];
}

export const sourceColumns: TableColumnsType<DataSourceRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [row.jdbc_url ?? "No JDBC URL", connectionAccess(row.username, row.has_password)]),
  },
  { title: "Scope", key: "scope", width: 130, render: (_value, row) => scopeCell(row) },
  { title: "Driver", dataIndex: "driver", width: 120, render: (value: string | null) => driverLabel(value) },
  {
    title: "Extra",
    dataIndex: "extra",
    width: 130,
    ellipsis: true,
    render: (value: Record<string, unknown>) => extraSummary(value, "jdbc"),
  },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

export const hostColumns: TableColumnsType<HostRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [`${row.hostname}:${row.port}`, connectionAccess(row.username, row.has_password)]),
  },
  { title: "Scope", key: "scope", width: 130, render: (_value, row) => scopeCell(row) },
  { title: "Password", dataIndex: "has_password", width: 100, render: secretLabel },
  { title: "Private key", dataIndex: "has_private_key", width: 110, render: secretLabel },
  {
    title: "Extra",
    dataIndex: "extra",
    width: 130,
    ellipsis: true,
    render: (value: Record<string, unknown>) => extraSummary(value, "ssh"),
  },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

export const httpColumns: TableColumnsType<HttpConnectionRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [row.base_url, connectionAccess(row.username, row.has_password)]),
  },
  { title: "Scope", key: "scope", width: 130, render: (_value, row) => scopeCell(row) },
  { title: "Password", dataIndex: "has_password", width: 100, render: secretLabel },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

export const smtpColumns: TableColumnsType<SmtpConnectionRow> = [
  {
    title: "Connection",
    dataIndex: "name",
    render: (value: string, row) =>
      nameCell(value, [`${row.host}:${row.port}`, `From ${row.from_address}`]),
  },
  { title: "Scope", key: "scope", width: 130, render: (_value, row) => scopeCell(row) },
  { title: "Security", dataIndex: "security", width: 110, render: securityLabel },
  { title: "Password", dataIndex: "has_password", width: 100, render: secretLabel },
  { title: "Max concurrent", key: "max_concurrency", width: 110, render: (_value, row) => seatLimitLabel(row) },
];

export function scopeCell(row: { team_id: number | null; team_name: string | null }) {
  return <Tag color={row.team_id === null ? "default" : "blue"}>{scopeLabel(row)}</Tag>;
}

export function nameCell(name: string, lines: string[]) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="font-medium text-foreground">{name}</span>
      {lines.filter(Boolean).map((line, index) => (
        <span key={index} className="max-w-[28rem] truncate text-xs text-fg-muted">
          {line}
        </span>
      ))}
    </div>
  );
}

export function connectionAccess(username: string | null, hasPassword: boolean): string {
  const user = username ? `User ${username}` : "No username";
  return `${user} · ${hasPassword ? "password stored" : "no password"}`;
}

export function securityLabel(value: SmtpSecurity) {
  switch (value) {
    case "starttls":
      return "STARTTLS";
    case "ssl":
      return "SSL/TLS";
    case "none":
      return "None";
    default: {
      const unexpected: never = value;
      return unexpected;
    }
  }
}

export function secretLabel(present: boolean) {
  return present ? "Stored" : "Not set";
}

export function withActions<Row extends { id: number }>(
  columns: TableColumnsType<Row>,
  onEdit: (row: Row) => void,
  onTest: (row: Row) => void,
  onDelete: (row: Row) => void,
  testingKey: string | null,
  kind: ConnectionKind,
  probes: Record<string, ProbeState>,
): TableColumnsType<Row> {
  return [
    ...columns,
    {
      title: "Health",
      key: "health",
      width: 150,
      render: (_value: unknown, row) => (
        <ProbeBadge probe={probes[`${kind}:${row.id}`] ?? IDLE_PROBE} />
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 168,
      render: (_value: unknown, row) => (
        <span style={{ display: "inline-flex", gap: 12 }}>
          <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => onEdit(row)}>
            Edit
          </Button>
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={testingKey === `${kind}:${row.id}`}
            onClick={() => onTest(row)}
          >
            Test
          </Button>
          <Button
            type="link"
            danger
            size="small"
            style={{ paddingInline: 0 }}
            onClick={() => onDelete(row)}
          >
            Delete
          </Button>
        </span>
      ),
    },
  ];
}

export function ProbeBadge({ probe }: { probe: ProbeState }) {
  switch (probe.status) {
    case "testing":
      return (
        <Tag color="blue">
          <Loader2 className="size-3 animate-spin" /> Testing
        </Tag>
      );
    case "ok":
      return <Tag color="green">Healthy · {probe.latency} ms</Tag>;
    case "error":
      return (
        <Tag color="red" title={probe.error ?? "Probe failed"}>
          Failed{probe.latency !== null ? ` · ${probe.latency} ms` : ""}
        </Tag>
      );
    default:
      return <Tag>Not tested</Tag>;
  }
}
