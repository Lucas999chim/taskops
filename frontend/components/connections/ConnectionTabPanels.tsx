"use client";

import { ChevronDown, Plus } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import { Button as ShadButton } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Alert, Button, Empty, Table } from "@/components/ui/kit";
import { unifiedConnectionColumns } from "@/components/connections/ConnectionColumns";
import {
  buildUnifiedConnections,
  matchesConnectionFilter,
  matchesUnifiedConnection,
} from "@/components/connections/connectionHelpers";
import {
  LIST_PAGE_SIZE,
  type ConnectionFilter,
  type UnifiedConnectionRow,
} from "@/components/connections/connectionTypes";
import type { ConnectionsController } from "@/components/connections/useConnectionsController";
import { clampPage, pageSlice } from "@/lib/pagination";
import { cn } from "@/lib/utils";

const FILTER_LABELS: Record<ConnectionFilter, string> = {
  all: "All",
  sources: "Data sources",
  hosts: "Hosts",
  http: "HTTP",
  smtp: "SMTP",
};

export function UnifiedConnectionsPanel({
  controller,
  filter,
  onFilterChange,
}: {
  controller: ConnectionsController;
  filter: ConnectionFilter;
  onFilterChange: (next: ConnectionFilter) => void;
}) {
  const {
    sources,
    hosts,
    httpConnections,
    smtpConnections,
    sourceError,
    hostError,
    httpError,
    smtpError,
    sourceLoading,
    hostLoading,
    httpLoading,
    smtpLoading,
    loadSources,
    loadHosts,
    loadHttp,
    loadSmtp,
    openCreate,
    openEdit,
    testConnection,
    confirmDelete,
    testingKey,
    probes,
  } = controller;

  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);

  const allRows = useMemo(
    () => buildUnifiedConnections(sources, hosts, httpConnections, smtpConnections),
    [hosts, httpConnections, smtpConnections, sources],
  );

  const counts = useMemo(
    () => ({
      all: allRows.length,
      sources: sources.length,
      hosts: hosts.length,
      http: httpConnections.length,
      smtp: smtpConnections.length,
    }),
    [allRows.length, hosts.length, httpConnections.length, smtpConnections.length, sources.length],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allRows.filter((row) => {
      if (!matchesConnectionFilter(row, filter)) return false;
      if (needle === "") return true;
      return matchesUnifiedConnection(row, needle);
    });
  }, [allRows, filter, query]);

  const safePage = clampPage(page, filtered.length, LIST_PAGE_SIZE);
  const visible = pageSlice(filtered, safePage, LIST_PAGE_SIZE);

  const loading =
    filter === "sources"
      ? sourceLoading
      : filter === "hosts"
        ? hostLoading
        : filter === "http"
          ? httpLoading
          : filter === "smtp"
            ? smtpLoading
            : sourceLoading || hostLoading || httpLoading || smtpLoading;

  const errors: Array<{ label: string; message: string; retry: () => void }> = [];
  if (sourceError) errors.push({ label: "Data sources", message: sourceError, retry: () => void loadSources() });
  if (hostError) errors.push({ label: "Hosts", message: hostError, retry: () => void loadHosts() });
  if (httpError) errors.push({ label: "HTTP connections", message: httpError, retry: () => void loadHttp() });
  if (smtpError) errors.push({ label: "SMTP connections", message: smtpError, retry: () => void loadSmtp() });

  const activeErrorMessage =
    errors.length > 0
      ? errors.map((item) => `${item.label}: ${item.message}`).join(" · ")
      : null;

  const columns = useMemo(
    () =>
      unifiedConnectionColumns(
        (row) => void testConnection(row.kind, row.id),
        (row) => openEdit(row),
        (row) => confirmDelete(row.kind, row.id, row.name),
        testingKey,
        probes,
      ),
    [confirmDelete, openEdit, probes, testConnection, testingKey],
  );

  const filterTotal = counts[filter];

  return (
    <Panel
      errorTitle="Could not load some connections"
      error={activeErrorMessage}
      onRetry={() => {
        for (const item of errors) item.retry();
      }}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
        <ListSearch
          label="Search connections"
          value={query}
          onChange={(value) => {
            setQuery(value);
            setPage(1);
          }}
        />
        <div
          role="group"
          aria-label="Connection type filter"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-surface-2/60 p-0.5"
        >
          {(["all", "sources", "hosts", "http", "smtp"] as const).map((key) => {
            const active = filter === key;
            return (
              <button
                key={key}
                type="button"
                data-testid={`connection-filter-${key}`}
                aria-pressed={active}
                onClick={() => {
                  onFilterChange(key);
                  setPage(1);
                }}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                  active
                    ? "bg-surface text-foreground shadow-sm"
                    : "text-fg-muted hover:text-foreground",
                )}
              >
                {FILTER_LABELS[key]}
                <span className="tabular-nums text-fg-muted">{counts[key]}</span>
              </button>
            );
          })}
        </div>
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {filterTotal}
        </span>
        <div className="ml-auto">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <ShadButton
                size="sm"
                data-testid="new-connection-trigger"
              >
                <Plus className="size-4" aria-hidden="true" />
                New connection
                <ChevronDown className="size-3.5 opacity-80" aria-hidden="true" />
              </ShadButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => openCreate("sources")}>
                Data source
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openCreate("hosts")}>
                SSH host
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openCreate("http")}>
                HTTP connection
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openCreate("smtp")}>
                SMTP connection
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <Table<UnifiedConnectionRow>
        size="middle"
        rowKey="key"
        columns={columns}
        dataSource={visible}
        loading={loading && allRows.length === 0}
        pagination={false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <EmptyHint
                  title={
                    activeErrorMessage && allRows.length === 0
                      ? "Connections could not be loaded"
                      : query.trim()
                        ? "No connections match this search"
                        : filter === "all"
                          ? "No connections yet"
                          : `No ${FILTER_LABELS[filter].toLowerCase()} yet`
                  }
                  hint={
                    activeErrorMessage && allRows.length === 0
                      ? "Use Retry above to load them again."
                      : query.trim()
                        ? "Clear the search or switch type filters to see every connection."
                        : "Use + New connection to add a data source, SSH host, HTTP, or SMTP connection."
                  }
                />
              }
            />
          ),
        }}
      />
      <ListPager
        page={safePage}
        total={filtered.length}
        pageSize={LIST_PAGE_SIZE}
        disabled={false}
        onChange={setPage}
      />
    </Panel>
  );
}

export function Panel({
  errorTitle,
  error,
  onRetry,
  children,
}: {
  errorTitle: string;
  error: string | null;
  onRetry: () => void;
  children: ReactNode;
}) {
  return (
    <>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title={errorTitle}
          description={error}
          action={
            <Button size="small" onClick={onRetry}>
              Retry
            </Button>
          }
        />
      ) : null}
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        {children}
      </div>
    </>
  );
}
