"use client";

import { Alert, Button, Empty, Table } from "@/components/ui/kit";
import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import type { ReactNode } from "react";
import {
  hostColumns,
  httpColumns,
  smtpColumns,
  sourceColumns,
  withActions,
} from "@/components/connections/ConnectionColumns";
import {
  createLabel,
} from "@/components/connections/connectionHelpers";
import {
  LIST_PAGE_SIZE,
  type DataSourceRow,
  type HostRow,
  type HttpConnectionRow,
  type SmtpConnectionRow,
} from "@/components/connections/connectionTypes";
import type { ConnectionsController } from "@/components/connections/useConnectionsController";

export function SourcesPanel({
  controller,
}: {
  controller: ConnectionsController;
}) {
  const {
    sourceError,
    loadSources,
    sourceQuery,
    setSourceQuery,
    sourceList,
    sources,
    sourceLoading,
    openCreate,
    openSourceEdit,
    testConnection,
    confirmDelete,
    testingKey,
    probes,
  } = controller;
  return (
    <Panel
      errorTitle="Could not load data sources"
      error={sourceError}
      onRetry={() => void loadSources()}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
        <ListSearch
          label="Search data sources"
          value={sourceQuery}
          onChange={(value) => { setSourceQuery(value); sourceList.setPage(1); }}
        />
        <span className="text-xs tabular-nums text-fg-muted">
          {sourceList.filtered.length} of {sources.length}
        </span>
        <Button
          type="primary"
          className="ml-auto"
          onClick={() => openCreate("sources")}
        >
          {`+ ${createLabel("sources")}`}
        </Button>
      </div>
      <Table<DataSourceRow>
        size="middle"
        rowKey="id"
        columns={withActions(
          sourceColumns,
          (row) => openSourceEdit(row),
          (row) => testConnection("source", row.id),
          (row) => confirmDelete("source", row.id, row.name),
          testingKey,
          "source",
          probes,
        )}
        dataSource={sourceList.visible}
        loading={sourceLoading}
        pagination={false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <EmptyHint
                  title={
                    sourceError
                      ? "Data sources could not be loaded"
                      : sourceQuery.trim()
                        ? "No data sources match this search"
                        : "No data sources yet"
                  }
                  hint={
                    sourceError
                      ? "Use Retry above to load them again."
                      : sourceQuery.trim()
                        ? "Clear the search to see every data source."
                        : "After you create one, reference it by name or id in sql_execute."
                  }
                />
              }
            />
          ),
        }}
      />
      <ListPager
        page={sourceList.page}
        total={sourceList.filtered.length}
        pageSize={LIST_PAGE_SIZE}
        disabled={false}
        onChange={sourceList.setPage}
      />
    </Panel>
  );
}

export function HostsPanel({
  controller,
}: {
  controller: ConnectionsController;
}) {
  const {
    hostError,
    loadHosts,
    hostQuery,
    setHostQuery,
    hostList,
    hosts,
    hostLoading,
    openCreate,
    openHostEdit,
    testConnection,
    confirmDelete,
    testingKey,
    probes,
  } = controller;
  return (
    <Panel
      errorTitle="Could not load hosts"
      error={hostError}
      onRetry={() => void loadHosts()}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
        <ListSearch label="Search hosts" value={hostQuery} onChange={(value) => { setHostQuery(value); hostList.setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {hostList.filtered.length} of {hosts.length}
        </span>
        <Button
          type="primary"
          className="ml-auto"
          onClick={() => openCreate("hosts")}
        >
          {`+ ${createLabel("hosts")}`}
        </Button>
      </div>
      <Table<HostRow>
        size="middle"
        rowKey="id"
        columns={withActions(
          hostColumns,
          (row) => openHostEdit(row),
          (row) => testConnection("host", row.id),
          (row) => confirmDelete("host", row.id, row.name),
          testingKey,
          "host",
          probes,
        )}
        dataSource={hostList.visible}
        loading={hostLoading}
        pagination={false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <EmptyHint
                  title={
                    hostError
                      ? "Hosts could not be loaded"
                      : hostQuery.trim()
                        ? "No hosts match this search"
                        : "No hosts yet"
                  }
                  hint={
                    hostError
                      ? "Use Retry above to load them again."
                      : hostQuery.trim()
                        ? "Clear the search to see every host."
                        : "After you create one, reference it by name or id in ssh."
                  }
                />
              }
            />
          ),
        }}
      />
      <ListPager
        page={hostList.page}
        total={hostList.filtered.length}
        pageSize={LIST_PAGE_SIZE}
        disabled={false}
        onChange={hostList.setPage}
      />
    </Panel>
  );
}

export function HttpPanel({
  controller,
}: {
  controller: ConnectionsController;
}) {
  const {
    httpError,
    loadHttp,
    httpQuery,
    setHttpQuery,
    httpList,
    httpConnections,
    httpLoading,
    openCreate,
    openHttpEdit,
    testConnection,
    confirmDelete,
    testingKey,
    probes,
  } = controller;
  return (
    <Panel
      errorTitle="Could not load HTTP connections"
      error={httpError}
      onRetry={() => void loadHttp()}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
        <ListSearch
          label="Search HTTP connections"
          value={httpQuery}
          onChange={(value) => { setHttpQuery(value); httpList.setPage(1); }}
        />
        <span className="text-xs tabular-nums text-fg-muted">
          {httpList.filtered.length} of {httpConnections.length}
        </span>
        <Button
          type="primary"
          className="ml-auto"
          onClick={() => openCreate("http")}
        >
          {`+ ${createLabel("http")}`}
        </Button>
      </div>
      <Table<HttpConnectionRow>
        size="middle"
        rowKey="id"
        columns={withActions(
          httpColumns,
          (row) => openHttpEdit(row),
          (row) => testConnection("http", row.id),
          (row) => confirmDelete("http", row.id, row.name),
          testingKey,
          "http",
          probes,
        )}
        dataSource={httpList.visible}
        loading={httpLoading}
        pagination={false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <EmptyHint
                  title={
                    httpError
                      ? "HTTP connections could not be loaded"
                      : httpQuery.trim()
                        ? "No HTTP connections match this search"
                        : "No HTTP connections yet"
                  }
                  hint={
                    httpError
                      ? "Use Retry above to load them again."
                      : httpQuery.trim()
                        ? "Clear the search to see every HTTP connection."
                        : "After you create one, reference it by name or id in http."
                  }
                />
              }
            />
          ),
        }}
      />
      <ListPager
        page={httpList.page}
        total={httpList.filtered.length}
        pageSize={LIST_PAGE_SIZE}
        disabled={false}
        onChange={httpList.setPage}
      />
    </Panel>
  );
}

export function SmtpPanel({
  controller,
}: {
  controller: ConnectionsController;
}) {
  const {
    smtpError,
    loadSmtp,
    smtpQuery,
    setSmtpQuery,
    smtpList,
    smtpConnections,
    smtpLoading,
    openCreate,
    openSmtpEdit,
    testConnection,
    confirmDelete,
    testingKey,
    probes,
  } = controller;
  return (
    <Panel
      errorTitle="Could not load SMTP connections"
      error={smtpError}
      onRetry={() => void loadSmtp()}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
        <ListSearch label="Search SMTP connections" value={smtpQuery} onChange={(value) => { setSmtpQuery(value); smtpList.setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {smtpList.filtered.length} of {smtpConnections.length}
        </span>
        <Button
          type="primary"
          className="ml-auto"
          onClick={() => openCreate("smtp")}
        >
          {`+ ${createLabel("smtp")}`}
        </Button>
      </div>
      <Table<SmtpConnectionRow>
        size="middle"
        rowKey="id"
        columns={withActions(
          smtpColumns,
          (row) => openSmtpEdit(row),
          (row) => testConnection("smtp", row.id),
          (row) => confirmDelete("smtp", row.id, row.name),
          testingKey,
          "smtp",
          probes,
        )}
        dataSource={smtpList.visible}
        loading={smtpLoading}
        pagination={false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <EmptyHint
                  title={
                    smtpError
                      ? "SMTP connections could not be loaded"
                      : smtpQuery.trim()
                        ? "No SMTP connections match this search"
                        : "No SMTP connections yet"
                  }
                  hint={
                    smtpError
                      ? "Use Retry above to load them again."
                      : smtpQuery.trim()
                        ? "Clear the search to see every SMTP connection."
                        : "After you create one, reference it by name or id in send email."
                  }
                />
              }
            />
          ),
        }}
      />
      <ListPager
        page={smtpList.page}
        total={smtpList.filtered.length}
        pageSize={LIST_PAGE_SIZE}
        disabled={false}
        onChange={smtpList.setPage}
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
