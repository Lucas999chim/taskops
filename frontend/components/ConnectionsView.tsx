"use client";

import { ConnectionExtraFields } from "@/components/ConnectionExtraFields";
import { EmptyHint } from "@/components/EmptyHint";
import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import {
  formatExtra,
  parseExtraText,
  readProxy,
  readSsl,
  readTimeout,
  type ConnectionExtraKind,
} from "@/lib/connectionExtra";
import { canConfigure } from "@/lib/session";
import {
  driverLabel,
  driverSelectOptions,
  driverUrlProblem,
  initialDriver,
  jdbcHelp,
  jdbcPlaceholder,
} from "@/lib/sqlDrivers";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, InputNumber, Modal, Select, Space, Table, Tabs } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useState, type ReactNode } from "react";


type DataSourceRow = {
  id: number;
  name: string;
  jdbc_url: string | null;
  driver: string | null;
  username: string | null;
  has_password: boolean;
  extra: Record<string, unknown>;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
};

type HostRow = {
  id: number;
  name: string;
  hostname: string;
  port: number;
  username: string | null;
  has_password: boolean;
  has_private_key: boolean;
  extra: Record<string, unknown>;
  max_concurrency: number | null;
  max_concurrency_default: number | null;
};

type SourceDraft = {
  name: string;
  jdbc_url: string;
  driver: string;
  username: string;
  password: string;
  extraText: string;
  maxConcurrency: number | null;
};

type HostDraft = {
  name: string;
  hostname: string;
  port: number | null;
  username: string;
  password: string;
  private_key: string;
  extraText: string;
  maxConcurrency: number | null;
};

const emptySource = (): SourceDraft => ({
  name: "",
  jdbc_url: "",
  driver: "sqlite",
  username: "",
  password: "",
  extraText: "{}",
  maxConcurrency: null,
});

type ConnectionTab = "sources" | "hosts";

const emptyHost = (): HostDraft => ({
  name: "",
  hostname: "",
  port: 22,
  username: "",
  password: "",
  private_key: "",
  extraText: "{}",
  maxConcurrency: null,
});

export function ConnectionsView() {
  const { message, modal } = App.useApp();
  const { me, ready } = useSession();
  const allowed = Boolean(me && canConfigure(me.role));
  const [sources, setSources] = useState<DataSourceRow[]>([]);
  const [hosts, setHosts] = useState<HostRow[]>([]);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [hostError, setHostError] = useState<string | null>(null);
  const [sourceLoading, setSourceLoading] = useState(true);
  const [hostLoading, setHostLoading] = useState(true);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [hostOpen, setHostOpen] = useState(false);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>(emptySource);
  const [hostDraft, setHostDraft] = useState<HostDraft>(emptyHost);
  const [savingSource, setSavingSource] = useState(false);
  const [savingHost, setSavingHost] = useState(false);
  const [sourceEditingId, setSourceEditingId] = useState<number | null>(null);
  const [hostEditingId, setHostEditingId] = useState<number | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [tab, setTab] = useState<ConnectionTab>("sources");
  const seatDefault =
    sources.find((row) => row.max_concurrency_default !== null)?.max_concurrency_default ??
    hosts.find((row) => row.max_concurrency_default !== null)?.max_concurrency_default ??
    null;

  const loadSources = useCallback(async () => {
    setSourceLoading(true);
    setSourceError(null);
    try {
      const response = await apiFetch("/data-sources");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setSources([]);
        setSourceError(explain(body, response.status));
        return;
      }
      const rows = parseSources(body);
      if (!rows) {
        setSources([]);
        setSourceError("Data source list has an unexpected format");
        return;
      }
      setSources(rows);
    } catch (cause: unknown) {
      setSources([]);
      setSourceError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSourceLoading(false);
    }
  }, []);

  const loadHosts = useCallback(async () => {
    setHostLoading(true);
    setHostError(null);
    try {
      const response = await apiFetch("/hosts");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setHosts([]);
        setHostError(explain(body, response.status));
        return;
      }
      const rows = parseHosts(body);
      if (!rows) {
        setHosts([]);
        setHostError("Host list has an unexpected format");
        return;
      }
      setHosts(rows);
    } catch (cause: unknown) {
      setHosts([]);
      setHostError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setHostLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    const timer = window.setTimeout(() => {
      void loadSources();
      void loadHosts();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [allowed, loadHosts, loadSources]);

  function openSource() {
    setSourceEditingId(null);
    setSourceDraft(emptySource());
    setSourceOpen(true);
  }

  function openSourceEdit(row: DataSourceRow) {
    setSourceEditingId(row.id);
    setSourceDraft({
      name: row.name,
      jdbc_url: row.jdbc_url ?? "",
      driver: initialDriver(row.driver, row.jdbc_url),
      username: row.username ?? "",
      password: "",
      extraText: formatExtra(row.extra),
      maxConcurrency: row.max_concurrency,
    });
    setSourceOpen(true);
  }

  function openHost() {
    setHostEditingId(null);
    setHostDraft(emptyHost());
    setHostOpen(true);
  }

  function openHostEdit(row: HostRow) {
    setHostEditingId(row.id);
    setHostDraft({
      name: row.name,
      hostname: row.hostname,
      port: row.port,
      username: row.username ?? "",
      password: "",
      private_key: "",
      extraText: formatExtra(row.extra),
      maxConcurrency: row.max_concurrency,
    });
    setHostOpen(true);
  }

  function closeSource() {
    if (savingSource) return;
    setSourceDraft(emptySource());
    setSourceEditingId(null);
    setSourceOpen(false);
  }

  function closeHost() {
    if (savingHost) return;
    setHostDraft(emptyHost());
    setHostEditingId(null);
    setHostOpen(false);
  }

  async function saveSource() {
    if (savingSource) return;
    const name = sourceDraft.name.trim();
    const jdbcUrl = sourceDraft.jdbc_url.trim();
    if (!name) {
      message.error("Enter a name");
      return;
    }
    if (!jdbcUrl) {
      message.error("Enter a JDBC URL");
      return;
    }
    if (!/^jdbc:[A-Za-z][A-Za-z0-9+.-]*:.+$/.test(jdbcUrl)) {
      message.error("JDBC URL must look like jdbc:<subprotocol>:<address>");
      return;
    }
    const pairProblem = driverUrlProblem(sourceDraft.driver, jdbcUrl);
    if (pairProblem) {
      message.error(pairProblem);
      return;
    }
    if (!validSeatLimit(sourceDraft.maxConcurrency)) {
      message.error("Max concurrency must be an integer of at least 1");
      return;
    }
    const parsed = parseExtraText(sourceDraft.extraText);
    if (!parsed.ok) {
      message.error(parsed.error);
      return;
    }
    const editing = sourceEditingId !== null;
    const driver = sourceDraft.driver.trim();
    const username = sourceDraft.username.trim();
    const payload: Record<string, unknown> = { name, jdbc_url: jdbcUrl };
    if (editing) {
      payload.driver = driver || null;
      payload.username = username || null;
      payload.extra = parsed.value;
      payload.max_concurrency = sourceDraft.maxConcurrency;
    } else {
      if (sourceDraft.maxConcurrency !== null) payload.max_concurrency = sourceDraft.maxConcurrency;
      if (driver) payload.driver = driver;
      if (username) payload.username = username;
      if (parsed.value && Object.keys(parsed.value).length > 0) payload.extra = parsed.value;
    }
    if (sourceDraft.password !== "") payload.password = sourceDraft.password;

    setSavingSource(true);
    try {
      const response = await apiFetch(editing ? `/data-sources/${sourceEditingId}` : "/data-sources", {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setSourceDraft(emptySource());
      setSourceEditingId(null);
      setSourceOpen(false);
      message.success(editing ? "Data source updated" : "Data source created");
      await loadSources();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingSource(false);
    }
  }

  async function saveHost() {
    if (savingHost) return;
    const name = hostDraft.name.trim();
    const hostname = hostDraft.hostname.trim();
    if (!name) {
      message.error("Enter a name");
      return;
    }
    if (!hostname) {
      message.error("Enter a host");
      return;
    }
    if (hostDraft.port === null || !Number.isInteger(hostDraft.port) || hostDraft.port < 1 || hostDraft.port > 65535) {
      message.error("Port must be an integer from 1 to 65535");
      return;
    }
    if (!validSeatLimit(hostDraft.maxConcurrency)) {
      message.error("Max concurrency must be an integer of at least 1");
      return;
    }
    const parsed = parseExtraText(hostDraft.extraText);
    if (!parsed.ok) {
      message.error(parsed.error);
      return;
    }
    const editing = hostEditingId !== null;
    const username = hostDraft.username.trim();
    const payload: Record<string, unknown> = { name, hostname, port: hostDraft.port };
    if (editing) {
      payload.username = username || null;
      payload.extra = parsed.value;
      payload.max_concurrency = hostDraft.maxConcurrency;
    } else {
      if (hostDraft.maxConcurrency !== null) payload.max_concurrency = hostDraft.maxConcurrency;
      if (username) payload.username = username;
      if (parsed.value && Object.keys(parsed.value).length > 0) payload.extra = parsed.value;
    }
    if (hostDraft.password !== "") payload.password = hostDraft.password;
    if (hostDraft.private_key !== "") payload.private_key = hostDraft.private_key;

    setSavingHost(true);
    try {
      const response = await apiFetch(editing ? `/hosts/${hostEditingId}` : "/hosts", {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setHostDraft(emptyHost());
      setHostEditingId(null);
      setHostOpen(false);
      message.success(editing ? "Host updated" : "Host created");
      await loadHosts();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingHost(false);
    }
  }

  function confirmDelete(kind: "source" | "host", id: number, name: string) {
    const label = kind === "source" ? "data source" : "host";
    modal.confirm({
      title: `Delete ${label} “${name}”?`,
      content: "If tasks still reference it, deletion is refused and those tasks are listed.",
      okText: "Delete",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => deleteConnection(kind, id),
    });
  }

  async function deleteConnection(kind: "source" | "host", id: number) {
    const path = kind === "source" ? `/data-sources/${id}` : `/hosts/${id}`;
    try {
      const response = await apiFetch(path, { method: "DELETE" });
      if (response.status === 204) {
        message.success(kind === "source" ? "Data source deleted" : "Host deleted");
        if (kind === "source") await loadSources();
        else await loadHosts();
        return;
      }
      const body: unknown = await response.json().catch(() => null);
      message.error(explain(body, response.status));
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function testConnection(kind: "source" | "host", id: number) {
    const key = `${kind}:${id}`;
    if (testingKey) return;
    setTestingKey(key);
    const path = kind === "source" ? `/data-sources/${id}/test` : `/hosts/${id}/test`;
    try {
      const response = await apiFetch(path, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      if (body && typeof body === "object" && "ok" in body && body.ok === true) {
        message.success("Connection succeeded");
        return;
      }
      const error =
        body && typeof body === "object" && "error" in body && typeof body.error === "string"
          ? probeError(body.error)
          : "Connection failed";
      message.error(error);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setTestingKey(null);
    }
  }

  function refreshActive(active: ConnectionTab) {
    switch (active) {
      case "sources":
        void loadSources();
        return;
      case "hosts":
        void loadHosts();
        return;
      default: {
        const unexpected: never = active;
        return unexpected;
      }
    }
  }

  function openCreate(active: ConnectionTab) {
    switch (active) {
      case "sources":
        openSource();
        return;
      case "hosts":
        openHost();
        return;
      default: {
        const unexpected: never = active;
        return unexpected;
      }
    }
  }

  if (ready && !allowed) return <Forbidden />;

  return (
    <>
      <PageHeader
        title="Connections"
        description="JDBC data sources and SSH hosts. Passwords and private keys are stored when you save a connection and are not shown again. Use Extra for timeout, SSL, and proxy."
        extra={
          <Space size={12}>
            <Button icon={<ReloadOutlined />} onClick={() => refreshActive(tab)}>
              Refresh
            </Button>
            <Button type="primary" onClick={() => openCreate(tab)}>
              {createLabel(tab)}
            </Button>
          </Space>
        }
      />
      <Tabs
        activeKey={tab}
        onChange={(key) => setTab(key === "hosts" ? "hosts" : "sources")}
        items={[
          {
            key: "sources",
            label: "Data sources",
            children: (
              <Panel
                errorTitle="Could not load data sources"
                error={sourceError}
                onRetry={() => void loadSources()}
              >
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
                  )}
                  dataSource={sources}
                  loading={sourceLoading}
                  pagination={false}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title={sourceError ? "Data sources could not be loaded" : "No data sources yet"}
                            hint={
                              sourceError
                                ? "Use Retry above to load them again."
                                : "After you create one, reference it by name or id in sql_execute."
                            }
                          />
                        }
                      />
                    ),
                  }}
                />
              </Panel>
            ),
          },
          {
            key: "hosts",
            label: "Hosts",
            children: (
              <Panel
                errorTitle="Could not load hosts"
                error={hostError}
                onRetry={() => void loadHosts()}
              >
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
                  )}
                  dataSource={hosts}
                  loading={hostLoading}
                  pagination={false}
                  locale={{
                    emptyText: (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          <EmptyHint
                            title={hostError ? "Hosts could not be loaded" : "No hosts yet"}
                            hint={
                              hostError
                                ? "Use Retry above to load them again."
                                : "After you create one, reference it by name or id in ssh."
                            }
                          />
                        }
                      />
                    ),
                  }}
                />
              </Panel>
            ),
          },
        ]}
      />
      {sourceOpen ? (
      <Modal
        title={sourceEditingId === null ? "New data source" : "Edit data source"}
        open={sourceOpen}
        okText={sourceEditingId === null ? "Create" : "Save"}
        cancelText="Cancel"
        confirmLoading={savingSource}
        destroyOnHidden
        width={720}
        onCancel={closeSource}
        onOk={() => void saveSource()}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "70vh", overflowY: "auto" }}>
          <Field label="Name">
            <Input
              autoFocus
              maxLength={255}
              value={sourceDraft.name}
              onChange={(event) => setSourceDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <Field label="Driver">
            <Select<string>
              style={{ width: "100%" }}
              value={sourceDraft.driver}
              options={driverSelectOptions(sourceDraft.driver)}
              onChange={(driver) => setSourceDraft((current) => ({ ...current, driver }))}
            />
            <FieldHint>
              sqlite, MySQL, PostgreSQL, and Oracle can be opened. The JDBC URL must use that driver.
            </FieldHint>
          </Field>
          <Field label="JDBC URL">
            <Input
              maxLength={1024}
              placeholder={jdbcPlaceholder(sourceDraft.driver)}
              value={sourceDraft.jdbc_url}
              onChange={(event) =>
                setSourceDraft((current) => ({ ...current, jdbc_url: event.target.value }))
              }
            />
            <FieldHint>{jdbcHelp(sourceDraft.driver)}</FieldHint>
          </Field>
          <Field label="Username">
            <Input
              maxLength={255}
              value={sourceDraft.username}
              onChange={(event) =>
                setSourceDraft((current) => ({ ...current, username: event.target.value }))
              }
            />
          </Field>
          <Field label="Password">
            <Input.Password
              autoComplete="new-password"
              maxLength={1024}
              placeholder={
                sourceEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored password"
              }
              value={sourceDraft.password}
              onChange={(event) =>
                setSourceDraft((current) => ({ ...current, password: event.target.value }))
              }
            />
          </Field>
          <SeatLimitField
            value={sourceDraft.maxConcurrency}
            platformDefault={seatDefault}
            onChange={(maxConcurrency) => setSourceDraft((current) => ({ ...current, maxConcurrency }))}
          />
          <ConnectionExtraFields
            kind="jdbc"
            driver={sourceDraft.driver}
            value={sourceDraft.extraText}
            onChange={(extraText) => setSourceDraft((current) => ({ ...current, extraText }))}
          />
        </div>
      </Modal>
      ) : null}
      {hostOpen ? (
      <Modal
        title={hostEditingId === null ? "New host" : "Edit host"}
        open={hostOpen}
        okText={hostEditingId === null ? "Create" : "Save"}
        cancelText="Cancel"
        confirmLoading={savingHost}
        destroyOnHidden
        width={720}
        onCancel={closeHost}
        onOk={() => void saveHost()}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "70vh", overflowY: "auto" }}>
          <Field label="Name">
            <Input
              autoFocus
              maxLength={255}
              value={hostDraft.name}
              onChange={(event) => setHostDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <Field label="Host">
            <Input
              maxLength={255}
              placeholder="Hostname or IP"
              value={hostDraft.hostname}
              onChange={(event) => setHostDraft((current) => ({ ...current, hostname: event.target.value }))}
            />
          </Field>
          <Field label="Port">
            <InputNumber
              min={1}
              max={65535}
              precision={0}
              style={{ width: "100%" }}
              value={hostDraft.port}
              onChange={(value) =>
                setHostDraft((current) => ({
                  ...current,
                  port: typeof value === "number" ? value : null,
                }))
              }
            />
          </Field>
          <Field label="Username">
            <Input
              maxLength={255}
              value={hostDraft.username}
              onChange={(event) => setHostDraft((current) => ({ ...current, username: event.target.value }))}
            />
          </Field>
          <Field label="Password">
            <Input.Password
              autoComplete="new-password"
              maxLength={8192}
              placeholder={
                hostEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored password"
              }
              value={hostDraft.password}
              onChange={(event) => setHostDraft((current) => ({ ...current, password: event.target.value }))}
            />
          </Field>
          <Field label="Private key">
            <Input.TextArea
              autoComplete="off"
              spellCheck={false}
              maxLength={65536}
              autoSize={{ minRows: 4, maxRows: 8 }}
              placeholder={
                hostEditingId === null
                  ? "Optional. Not shown again after submit"
                  : "Leave blank to keep the stored private key"
              }
              value={hostDraft.private_key}
              onChange={(event) =>
                setHostDraft((current) => ({ ...current, private_key: event.target.value }))
              }
            />
          </Field>
          <SeatLimitField
            value={hostDraft.maxConcurrency}
            platformDefault={seatDefault}
            onChange={(maxConcurrency) => setHostDraft((current) => ({ ...current, maxConcurrency }))}
          />
          <ConnectionExtraFields
            kind="ssh"
            value={hostDraft.extraText}
            onChange={(extraText) => setHostDraft((current) => ({ ...current, extraText }))}
          />
        </div>
      </Modal>
      ) : null}
    </>
  );
}

const sourceColumns: TableColumnsType<DataSourceRow> = [
  { title: "Name", dataIndex: "name" },
  { title: "JDBC URL", dataIndex: "jdbc_url", ellipsis: true, render: textOrDash },
  { title: "Driver", dataIndex: "driver", render: (value: string | null) => driverLabel(value) },
  { title: "Username", dataIndex: "username", render: textOrDash },
  { title: "Password", dataIndex: "has_password", render: secretLabel },
  {
    title: "Extra",
    dataIndex: "extra",
    ellipsis: true,
    render: (value: Record<string, unknown>) => extraSummary(value, "jdbc"),
  },
  { title: "Max concurrency", key: "max_concurrency", width: 104, render: (_value, row) => seatLimitLabel(row) },
];

const hostColumns: TableColumnsType<HostRow> = [
  { title: "Name", dataIndex: "name" },
  { title: "Host", dataIndex: "hostname" },
  { title: "Port", dataIndex: "port", width: 88 },
  { title: "Username", dataIndex: "username", render: textOrDash },
  { title: "Password", dataIndex: "has_password", render: secretLabel },
  { title: "Private key", dataIndex: "has_private_key", render: secretLabel },
  {
    title: "Extra",
    dataIndex: "extra",
    ellipsis: true,
    render: (value: Record<string, unknown>) => extraSummary(value, "ssh"),
  },
  { title: "Max concurrency", key: "max_concurrency", width: 104, render: (_value, row) => seatLimitLabel(row) },
];

function createLabel(tab: ConnectionTab): string {
  switch (tab) {
    case "sources":
      return "New data source";
    case "hosts":
      return "New host";
    default: {
      const unexpected: never = tab;
      return unexpected;
    }
  }
}

function Panel({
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
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        {children}
      </div>
    </>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{label}</span>
      {children}
    </label>
  );
}

function FieldHint({ children }: { children: ReactNode }) {
  return <span style={{ fontSize: 12, lineHeight: "20px", color: "#6B7280" }}>{children}</span>;
}

function textOrDash(value: string | null | undefined) {
  return value ? value : "—";
}

function secretLabel(present: boolean) {
  return present ? "Stored" : "Not set";
}

function parseSources(body: unknown): DataSourceRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: DataSourceRow[] = [];
  for (const item of body) {
    const row = readSource(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function parseHosts(body: unknown): HostRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: HostRow[] = [];
  for (const item of body) {
    const row = readHost(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function readSource(item: unknown): DataSourceRow | null {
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
  };
}

function readHost(item: unknown): HostRow | null {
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
  };
}

function readExtra(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function extraSummary(extra: Record<string, unknown>, kind: ConnectionExtraKind): string {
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

function hasStoredProxy(extra: Record<string, unknown>): boolean {
  return "proxy" in extra || "proxy_jump" in extra;
}

function optionalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

function validSeatLimit(value: number | null): boolean {
  return value === null || (Number.isInteger(value) && value >= 1);
}

function seatLimitLabel(row: { max_concurrency: number | null; max_concurrency_default: number | null }) {
  if (row.max_concurrency !== null) return String(row.max_concurrency);
  return row.max_concurrency_default !== null ? `Default ${row.max_concurrency_default}` : "Default";
}

function SeatLimitField({
  value,
  platformDefault,
  onChange,
}: {
  value: number | null;
  platformDefault: number | null;
  onChange: (value: number | null) => void;
}) {
  return (
    <Field label="Max concurrency">
      <InputNumber<number>
        min={1}
        precision={0}
        style={{ width: "100%" }}
        placeholder={platformDefault !== null ? `Default ${platformDefault}` : "Default"}
        value={value}
        onChange={(next) => onChange(typeof next === "number" ? next : null)}
      />
      <FieldHint>
        Nodes that open this connection at the same time, across all runs. Leave blank for the platform
        default. Extra nodes wait for a free seat.
      </FieldHint>
    </Field>
  );
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function withActions<Row extends { id: number }>(
  columns: TableColumnsType<Row>,
  onEdit: (row: Row) => void,
  onTest: (row: Row) => void,
  onDelete: (row: Row) => void,
  testingKey: string | null,
  kind: "source" | "host",
): TableColumnsType<Row> {
  return [
    ...columns,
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

function referencedTaskMessage(detail: unknown): string | null {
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

function probeError(error: string): string {
  if (error === "host has no password or private key") return "This host has no password or private key";
  if (error === "connection timed out") return "Connection timed out";
  if (error === "ssh is not available") return "ssh is not available on this machine";
  if (error === "ssh connection failed" || error === "connection failed") return "Connection failed";
  return error;
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    const blocked = referencedTaskMessage(detail);
    if (blocked) return blocked;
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
