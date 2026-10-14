"use client";

import { Forbidden } from "@/components/Forbidden";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import { canConfigure } from "@/lib/session";
import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, InputNumber, Modal, Table, Tabs, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useState, type ReactNode } from "react";


type DataSourceRow = {
  id: number;
  name: string;
  jdbc_url: string | null;
  driver: string | null;
  username: string | null;
  has_password: boolean;
};

type HostRow = {
  id: number;
  name: string;
  hostname: string;
  port: number;
  username: string | null;
  has_password: boolean;
  has_private_key: boolean;
};

type SourceDraft = {
  name: string;
  jdbc_url: string;
  driver: string;
  username: string;
  password: string;
};

type HostDraft = {
  name: string;
  hostname: string;
  port: number | null;
  username: string;
  password: string;
  private_key: string;
};

const emptySource = (): SourceDraft => ({
  name: "",
  jdbc_url: "",
  driver: "",
  username: "",
  password: "",
});

const emptyHost = (): HostDraft => ({
  name: "",
  hostname: "",
  port: 22,
  username: "",
  password: "",
  private_key: "",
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
  const [creatingSource, setCreatingSource] = useState(false);
  const [creatingHost, setCreatingHost] = useState(false);
  const [testingKey, setTestingKey] = useState<string | null>(null);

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
        setSourceError("数据源列表格式不正确");
        return;
      }
      setSources(rows);
    } catch (cause: unknown) {
      setSources([]);
      setSourceError(cause instanceof Error ? cause.message : "请求失败");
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
        setHostError("主机列表格式不正确");
        return;
      }
      setHosts(rows);
    } catch (cause: unknown) {
      setHosts([]);
      setHostError(cause instanceof Error ? cause.message : "请求失败");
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
    setSourceDraft(emptySource());
    setSourceOpen(true);
  }

  function openHost() {
    setHostDraft(emptyHost());
    setHostOpen(true);
  }

  function closeSource() {
    if (creatingSource) return;
    setSourceDraft(emptySource());
    setSourceOpen(false);
  }

  function closeHost() {
    if (creatingHost) return;
    setHostDraft(emptyHost());
    setHostOpen(false);
  }

  async function createSource() {
    if (creatingSource) return;
    const name = sourceDraft.name.trim();
    const jdbcUrl = sourceDraft.jdbc_url.trim();
    if (!name) {
      message.error("请填写名称");
      return;
    }
    if (!jdbcUrl) {
      message.error("请填写 JDBC URL");
      return;
    }
    if (!/^jdbc:[A-Za-z][A-Za-z0-9+.-]*:.+$/.test(jdbcUrl)) {
      message.error("JDBC URL 须形如 jdbc:<子协议>:<地址>");
      return;
    }
    const payload: Record<string, string> = { name, jdbc_url: jdbcUrl };
    const driver = sourceDraft.driver.trim();
    const username = sourceDraft.username.trim();
    if (driver) payload.driver = driver;
    if (username) payload.username = username;
    if (sourceDraft.password !== "") payload.password = sourceDraft.password;

    setCreatingSource(true);
    try {
      const response = await apiFetch("/data-sources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setSourceDraft(emptySource());
      setSourceOpen(false);
      message.success("已创建数据源");
      await loadSources();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setCreatingSource(false);
    }
  }

  async function createHost() {
    if (creatingHost) return;
    const name = hostDraft.name.trim();
    const hostname = hostDraft.hostname.trim();
    if (!name) {
      message.error("请填写名称");
      return;
    }
    if (!hostname) {
      message.error("请填写主机");
      return;
    }
    if (hostDraft.port === null || !Number.isInteger(hostDraft.port) || hostDraft.port < 1 || hostDraft.port > 65535) {
      message.error("端口必须是 1 到 65535 的整数");
      return;
    }
    const payload: Record<string, string | number> = {
      name,
      hostname,
      port: hostDraft.port,
    };
    const username = hostDraft.username.trim();
    if (username) payload.username = username;
    if (hostDraft.password !== "") payload.password = hostDraft.password;
    if (hostDraft.private_key !== "") payload.private_key = hostDraft.private_key;

    setCreatingHost(true);
    try {
      const response = await apiFetch("/hosts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      setHostDraft(emptyHost());
      setHostOpen(false);
      message.success("已创建主机");
      await loadHosts();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setCreatingHost(false);
    }
  }

  function confirmDelete(kind: "source" | "host", id: number, name: string) {
    const label = kind === "source" ? "数据源" : "主机";
    modal.confirm({
      title: `删除${label}「${name}」？`,
      content: "若仍被任务引用，删除会被拒绝，并列出这些任务。",
      okText: "删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: () => deleteConnection(kind, id),
    });
  }

  async function deleteConnection(kind: "source" | "host", id: number) {
    const path = kind === "source" ? `/data-sources/${id}` : `/hosts/${id}`;
    try {
      const response = await apiFetch(path, { method: "DELETE" });
      if (response.status === 204) {
        message.success(kind === "source" ? "已删除数据源" : "已删除主机");
        if (kind === "source") await loadSources();
        else await loadHosts();
        return;
      }
      const body: unknown = await response.json().catch(() => null);
      message.error(explain(body, response.status));
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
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
        message.success("连接成功");
        return;
      }
      const error =
        body && typeof body === "object" && "error" in body && typeof body.error === "string"
          ? probeError(body.error)
          : "连接失败";
      message.error(error);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setTestingKey(null);
    }
  }

  if (ready && !allowed) return <Forbidden />;

  return (
    <>
      <header style={{ marginBottom: 16 }}>
        <Typography.Title
          level={4}
          style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
        >
          连接
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
          JDBC 数据源和 ssh 主机。密码与私钥只在创建时写入，列表不会回显。
        </Typography.Paragraph>
      </header>
      <Tabs
        items={[
          {
            key: "sources",
            label: "数据源",
            children: (
              <Panel
                errorTitle="数据源加载失败"
                error={sourceError}
                onRetry={() => void loadSources()}
                onRefresh={() => void loadSources()}
                createLabel="新建数据源"
                onCreate={openSource}
              >
                <Table<DataSourceRow>
                  size="middle"
                  rowKey="id"
                  columns={withActions(
                    sourceColumns,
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
                          <EmptyCopy title="还没有数据源" hint="创建后可在 sql_execute 里按名称或 id 引用" />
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
            label: "主机",
            children: (
              <Panel
                errorTitle="主机加载失败"
                error={hostError}
                onRetry={() => void loadHosts()}
                onRefresh={() => void loadHosts()}
                createLabel="新建主机"
                onCreate={openHost}
              >
                <Table<HostRow>
                  size="middle"
                  rowKey="id"
                  columns={withActions(
                    hostColumns,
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
                          <EmptyCopy title="还没有主机" hint="创建后可在 ssh 里按名称或 id 引用" />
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
      <Modal
        title="新建数据源"
        open={sourceOpen}
        okText="创建"
        cancelText="取消"
        confirmLoading={creatingSource}
        destroyOnHidden
        onCancel={closeSource}
        onOk={() => void createSource()}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Field label="名称">
            <Input
              autoFocus
              maxLength={255}
              value={sourceDraft.name}
              onChange={(event) => setSourceDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <Field label="JDBC URL">
            <Input
              maxLength={1024}
              placeholder="jdbc:sqlite:/path/to.db"
              value={sourceDraft.jdbc_url}
              onChange={(event) =>
                setSourceDraft((current) => ({ ...current, jdbc_url: event.target.value }))
              }
            />
          </Field>
          <Field label="驱动">
            <Input
              maxLength={255}
              placeholder="可选，例如 sqlite"
              value={sourceDraft.driver}
              onChange={(event) => setSourceDraft((current) => ({ ...current, driver: event.target.value }))}
            />
          </Field>
          <Field label="用户名">
            <Input
              maxLength={255}
              value={sourceDraft.username}
              onChange={(event) =>
                setSourceDraft((current) => ({ ...current, username: event.target.value }))
              }
            />
          </Field>
          <Field label="密码">
            <Input.Password
              autoComplete="new-password"
              maxLength={1024}
              placeholder="可选。提交后不会回显"
              value={sourceDraft.password}
              onChange={(event) =>
                setSourceDraft((current) => ({ ...current, password: event.target.value }))
              }
            />
          </Field>
        </div>
      </Modal>
      <Modal
        title="新建主机"
        open={hostOpen}
        okText="创建"
        cancelText="取消"
        confirmLoading={creatingHost}
        destroyOnHidden
        onCancel={closeHost}
        onOk={() => void createHost()}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Field label="名称">
            <Input
              autoFocus
              maxLength={255}
              value={hostDraft.name}
              onChange={(event) => setHostDraft((current) => ({ ...current, name: event.target.value }))}
            />
          </Field>
          <Field label="主机">
            <Input
              maxLength={255}
              placeholder="hostname 或 IP"
              value={hostDraft.hostname}
              onChange={(event) => setHostDraft((current) => ({ ...current, hostname: event.target.value }))}
            />
          </Field>
          <Field label="端口">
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
          <Field label="用户名">
            <Input
              maxLength={255}
              value={hostDraft.username}
              onChange={(event) => setHostDraft((current) => ({ ...current, username: event.target.value }))}
            />
          </Field>
          <Field label="密码">
            <Input.Password
              autoComplete="new-password"
              maxLength={8192}
              placeholder="可选。提交后不会回显"
              value={hostDraft.password}
              onChange={(event) => setHostDraft((current) => ({ ...current, password: event.target.value }))}
            />
          </Field>
          <Field label="私钥">
            <Input.TextArea
              autoComplete="off"
              spellCheck={false}
              maxLength={65536}
              autoSize={{ minRows: 4, maxRows: 8 }}
              placeholder={"可选。提交后不会回显"}
              value={hostDraft.private_key}
              onChange={(event) =>
                setHostDraft((current) => ({ ...current, private_key: event.target.value }))
              }
            />
          </Field>
        </div>
      </Modal>
    </>
  );
}

const sourceColumns: TableColumnsType<DataSourceRow> = [
  { title: "名称", dataIndex: "name" },
  { title: "JDBC URL", dataIndex: "jdbc_url", ellipsis: true, render: textOrDash },
  { title: "驱动", dataIndex: "driver", render: textOrDash },
  { title: "用户名", dataIndex: "username", render: textOrDash },
  { title: "密码", dataIndex: "has_password", render: secretLabel },
];

const hostColumns: TableColumnsType<HostRow> = [
  { title: "名称", dataIndex: "name" },
  { title: "主机", dataIndex: "hostname" },
  { title: "端口", dataIndex: "port", width: 88 },
  { title: "用户名", dataIndex: "username", render: textOrDash },
  { title: "密码", dataIndex: "has_password", render: secretLabel },
  { title: "私钥", dataIndex: "has_private_key", render: secretLabel },
];

function Panel({
  errorTitle,
  error,
  onRetry,
  onRefresh,
  createLabel,
  onCreate,
  children,
}: {
  errorTitle: string;
  error: string | null;
  onRetry: () => void;
  onRefresh: () => void;
  createLabel: string;
  onCreate: () => void;
  children: ReactNode;
}) {
  return (
    <>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginBottom: 16 }}>
        <Button icon={<ReloadOutlined />} onClick={onRefresh}>
          刷新
        </Button>
        <Button type="primary" onClick={onCreate}>
          {createLabel}
        </Button>
      </div>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title={errorTitle}
          description={error}
          action={
            <Button size="small" onClick={onRetry}>
              重试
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

function EmptyCopy({ title, hint }: { title: string; hint: string }) {
  return (
    <div>
      <div style={{ color: "#111827", lineHeight: "22px" }}>{title}</div>
      <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>{hint}</div>
    </div>
  );
}

function textOrDash(value: string | null | undefined) {
  return value ? value : "—";
}

function secretLabel(present: boolean) {
  return present ? "已写入" : "未设置";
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
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function withActions<Row extends { id: number }>(
  columns: TableColumnsType<Row>,
  onTest: (row: Row) => void,
  onDelete: (row: Row) => void,
  testingKey: string | null,
  kind: "source" | "host",
): TableColumnsType<Row> {
  return [
    ...columns,
    {
      title: "操作",
      key: "actions",
      width: 120,
      render: (_value: unknown, row) => (
        <span style={{ display: "inline-flex", gap: 12 }}>
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={testingKey === `${kind}:${row.id}`}
            onClick={() => onTest(row)}
          >
            测试
          </Button>
          <Button
            type="link"
            danger
            size="small"
            style={{ paddingInline: 0 }}
            onClick={() => onDelete(row)}
          >
            删除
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
    labels.push(`${row.name}（${row.id}）`);
  }
  return `仍被任务引用，不能删除：${labels.join("、")}`;
}

function probeError(error: string): string {
  if (error === "only jdbc:sqlite URLs can be tested") return "当前只能测试 jdbc:sqlite";
  if (error === "host has no password or private key") return "主机没有密码或私钥";
  if (error === "connection timed out") return "连接超时";
  if (error === "ssh is not available") return "本机没有 ssh 命令";
  if (error === "ssh connection failed" || error === "connection failed") return "连接失败";
  return error;
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    const blocked = referencedTaskMessage(detail);
    if (blocked) return blocked;
    if (typeof detail === "string" && detail.length > 0) {
      if (detail.includes("jdbc:<subprotocol>")) return "JDBC URL 须形如 jdbc:<子协议>:<地址>";
      return detail;
    }
    if (Array.isArray(detail)) {
      const first = detail[0];
      if (first && typeof first === "object" && "msg" in first && typeof first.msg === "string") {
        const msg = first.msg.replace(/^Value error,\s*/, "");
        if (msg.includes("jdbc:<subprotocol>")) return "JDBC URL 须形如 jdbc:<子协议>:<地址>";
        return msg;
      }
    }
  }
  return `请求失败（${status}）`;
}
