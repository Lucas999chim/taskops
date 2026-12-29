"use client";

import { ChevronDown, Plus } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { Button as ShadButton } from "@/components/ui/button";
import {
  FacetedFilterBar,
  STATUS_DOT,
  optionCounts,
  type FacetField,
} from "@/components/ui/FacetedFilterBar";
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
  matchesUnifiedConnection,
  scopeLabel,
} from "@/components/connections/connectionHelpers";
import {
  CONNECTION_FILTERS,
  CONNECTION_FILTER_ALIASES,
  LIST_PAGE_SIZE,
  type ConnectionFilter,
  type UnifiedConnectionRow,
} from "@/components/connections/connectionTypes";
import type { ConnectionsController } from "@/components/connections/useConnectionsController";
import { clampPage, pageSlice } from "@/lib/pagination";
import { tabFromSearch } from "@/lib/useTabQuery";

const TYPE_LABELS: Record<string, string> = {
  sources: "Data sources",
  hosts: "Hosts",
  http: "HTTP",
  smtp: "SMTP",
};

const TYPE_FOR_KIND: Record<UnifiedConnectionRow["kind"], string> = {
  source: "sources",
  host: "hosts",
  http: "http",
  smtp: "smtp",
};

const STATUS_OPTIONS = [
  { value: "ok", label: "Healthy" },
  { value: "error", label: "Failed" },
  { value: "testing", label: "Testing" },
  { value: "idle", label: "Not tested" },
];

function typesFromTab(tab: ConnectionFilter): string[] {
  return tab === "all" ? [] : [tab];
}

function currentTabTypes(): string[] {
  const tab = tabFromSearch(
    window.location.search,
    CONNECTION_FILTERS,
    "all",
    CONNECTION_FILTER_ALIASES,
  );
  return typesFromTab(tab);
}

export function UnifiedConnectionsPanel({
  controller,
}: {
  controller: ConnectionsController;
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
  const [types, setTypes] = useState<string[]>(() => currentTabTypes());
  const [scopes, setScopes] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [page, setPage] = useState(1);

  useEffect(() => {
    function onPop() {
      setTypes(currentTabTypes());
      setPage(1);
    }
    window.addEventListener("popstate", onPop);
    // Normalize legacy aliased ?tab= keys (for example data-sources) in place.
    const raw = new URLSearchParams(window.location.search).get("tab");
    if (raw && !(CONNECTION_FILTERS as readonly string[]).includes(raw)) {
      const aliases = CONNECTION_FILTER_ALIASES as Record<string, string>;
      if (Object.prototype.hasOwnProperty.call(aliases, raw)) {
        const url = new URL(window.location.href);
        url.searchParams.set("tab", aliases[raw]);
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      }
    }
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function changeTypes(next: string[]) {
    setTypes(next);
    setPage(1);
    const tab: ConnectionFilter = next.length === 1 ? (next[0] as ConnectionFilter) : "all";
    const url = new URL(window.location.href);
    if (url.searchParams.get("tab") === tab) return;
    url.searchParams.set("tab", tab);
    window.history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }

  const allRows = useMemo(
    () => buildUnifiedConnections(sources, hosts, httpConnections, smtpConnections),
    [hosts, httpConnections, smtpConnections, sources],
  );

  const scopeOf = (row: UnifiedConnectionRow) =>
    row.team_id === null ? "global" : `team:${row.team_id}`;
  const statusOf = (row: UnifiedConnectionRow) => probes[row.key]?.status ?? "idle";

  const typeCounts = optionCounts(allRows, (row) => TYPE_FOR_KIND[row.kind]);
  const scopeCounts = optionCounts(allRows, (row) => scopeOf(row));
  const statusCounts = optionCounts(allRows, (row) => statusOf(row));

  const scopeLabelMap = new Map<string, string>([["global", "Global"]]);
  for (const row of allRows) {
    const value = row.team_id === null ? "global" : `team:${row.team_id}`;
    if (!scopeLabelMap.has(value)) scopeLabelMap.set(value, scopeLabel(row));
  }
  const scopeOptions = Array.from(scopeLabelMap.entries())
    .map(([value, label]) => ({ value, label, count: scopeCounts.get(value) ?? 0 }))
    .sort((left, right) =>
      left.value === "global" ? -1 : right.value === "global" ? 1 : left.label.localeCompare(right.label),
    );

  const filtersActive =
    Boolean(query.trim()) || types.length > 0 || scopes.length > 0 || statuses.length > 0;

  const needle = query.trim().toLowerCase();
  const filtered = allRows.filter((row) => {
    if (types.length > 0 && !types.includes(TYPE_FOR_KIND[row.kind])) return false;
    if (scopes.length > 0 && !scopes.includes(scopeOf(row))) return false;
    if (statuses.length > 0 && !statuses.includes(statusOf(row))) return false;
    if (needle === "") return true;
    return matchesUnifiedConnection(row, needle);
  });

  const safePage = clampPage(page, filtered.length, LIST_PAGE_SIZE);
  const visible = pageSlice(filtered, safePage, LIST_PAGE_SIZE);

  const loadingFor = (key: string) =>
    key === "sources"
      ? sourceLoading
      : key === "hosts"
        ? hostLoading
        : key === "http"
          ? httpLoading
          : smtpLoading;
  const loading =
    types.length === 0
      ? sourceLoading || hostLoading || httpLoading || smtpLoading
      : types.some((key) => loadingFor(key));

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

  const fields: FacetField[] = [
    {
      key: "type",
      label: "Type",
      ariaLabel: "Type filter",
      options: (["sources", "hosts", "http", "smtp"] as const).map((key) => ({
        value: key,
        label: TYPE_LABELS[key],
        count: typeCounts.get(key) ?? 0,
      })),
      selected: types,
      onChange: changeTypes,
    },
    {
      key: "scope",
      label: "Scope",
      ariaLabel: "Scope filter",
      options: scopeOptions,
      selected: scopes,
      onChange: (next) => {
        setScopes(next);
        setPage(1);
      },
    },
    {
      key: "status",
      label: "Status",
      ariaLabel: "Status filter",
      options: STATUS_OPTIONS.map((option) => ({
        value: option.value,
        label: option.label,
        dot: STATUS_DOT[option.value],
        count: statusCounts.get(option.value) ?? 0,
      })),
      selected: statuses,
      onChange: (next) => {
        setStatuses(next);
        setPage(1);
      },
    },
  ];

  function resetFilters() {
    setQuery("");
    setScopes([]);
    setStatuses([]);
    changeTypes([]);
  }

  return (
    <Panel
      errorTitle="Could not load some connections"
      error={activeErrorMessage}
      onRetry={() => {
        for (const item of errors) item.retry();
      }}
    >
      <div className="p-3 pb-0">
        <FacetedFilterBar
          testId="connections-filter-bar"
          fields={fields}
          search={{
            value: query,
            onChange: (value) => {
              setQuery(value);
              setPage(1);
            },
            label: "Search connections",
            placeholder: "Search connections",
          }}
          shown={filtered.length}
          total={allRows.length}
          onReset={resetFilters}
          resetDisabled={!filtersActive}
          actions={
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <ShadButton size="sm" data-testid="new-connection-trigger">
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
          }
        />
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
                      : filtersActive
                        ? "No connections match these filters"
                        : "No connections yet"
                  }
                  hint={
                    activeErrorMessage && allRows.length === 0
                      ? "Use Retry above to load them again."
                      : filtersActive
                        ? "Clear the search or adjust the filters to see every connection."
                        : "Use + New connection to add a data source, SSH host, HTTP, or SMTP connection."
                  }
                  action={
                    filtersActive ? (
                      <Button size="small" onClick={resetFilters}>
                        Clear filters
                      </Button>
                    ) : undefined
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
