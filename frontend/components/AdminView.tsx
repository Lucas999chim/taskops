"use client";

import { Forbidden } from "@/components/Forbidden";
import { HealthProbe } from "@/components/HealthProbe";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import type { RoleName } from "@/lib/session";
import { App, Button, Input, Popconfirm, Select, Space, Switch, Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useState, type ReactNode } from "react";

type RoleRow = {
  key: string;
  role: string;
  note: string;
};

type MappingRow = {
  id: number;
  ldap_group: string;
  role: RoleName;
};

const columns: TableColumnsType<RoleRow> = [
  { title: "Role", dataIndex: "role", width: 160 },
  { title: "Description", dataIndex: "note" },
];

const roles: RoleRow[] = [
  { key: "viewer", role: "viewer", note: "Read published tasks, plus their own runs, logs, and audits." },
  { key: "operator", role: "operator", note: "Can trigger published tasks and cancel their own runs." },
  {
    key: "developer",
    role: "developer",
    note: "Can configure tasks, data sources, and hosts, and publish versions. Cannot manage other people's runs.",
  },
  { key: "admin", role: "admin", note: "Can manage role mappings and cancel other people's runs. Audits remain append-only." },
];

const roleOptions = [
  { value: "viewer", label: "viewer" },
  { value: "operator", label: "operator" },
  { value: "developer", label: "developer" },
  { value: "admin", label: "admin" },
];

export function AdminView() {
  const { me, ready } = useSession();
  if (!ready) return null;
  if (!me || me.role !== "admin") return <Forbidden />;

  return (
    <>
      <header style={{ marginBottom: 16 }}>
        <Typography.Title
          level={4}
          style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
        >
          Admin
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
          Four roles: viewer, operator, developer, and admin. LDAP users must be on the login whitelist,
          and unmapped LDAP groups are denied by default.
        </Typography.Paragraph>
      </header>
      <Section title="Roles">
        <Table<RoleRow>
          size="middle"
          rowKey="key"
          columns={columns}
          dataSource={roles}
          pagination={false}
        />
      </Section>
      <Section title="LDAP group mappings">
        <RoleMappings />
      </Section>
      <Section title="Login whitelist">
        <LoginWhitelist />
      </Section>
      <Section title="Local admin">
        <Typography.Paragraph style={{ margin: 0, padding: 16 }}>
          One local emergency admin is created from server configuration. It is not a fifth role.
          The password is hashed on first startup, and later changes to that configuration do not
          reset it. This page cannot create another local admin. The local admin is not checked
          against the login whitelist.
        </Typography.Paragraph>
      </Section>
      <Section title="Service accounts">
        <ServiceAccounts />
      </Section>
      <Section title="API">
        <div style={{ padding: 16 }}>
          <HealthProbe />
          <Typography.Paragraph style={{ margin: "12px 0 0" }}>
            <a href="/api-docs">Integration API reference</a>
          </Typography.Paragraph>
        </div>
      </Section>
    </>
  );
}

function RoleMappings() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<MappingRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [group, setGroup] = useState("");
  const [role, setRole] = useState<RoleName>("viewer");
  const [saving, setSaving] = useState(false);
  const [formKey, setFormKey] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/role-mappings");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      setRows(
        body.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const record = item as Record<string, unknown>;
          if (typeof record.id !== "number" || typeof record.ldap_group !== "string") return [];
          if (
            record.role !== "viewer" &&
            record.role !== "operator" &&
            record.role !== "developer" &&
            record.role !== "admin"
          ) {
            return [];
          }
          return [{ id: record.id, ldap_group: record.ldap_group, role: record.role }];
        }),
      );
    } catch (cause: unknown) {
      setRows([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function createMapping() {
    const ldapGroup = group.trim();
    if (!ldapGroup) {
      message.error("Enter an LDAP group");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch("/role-mappings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ldap_group: ldapGroup, role }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(response.status === 409 ? "This LDAP group already has a mapping" : explain(body, response.status));
        return;
      }
      setGroup("");
      setRole("viewer");
      setFormKey((value) => value + 1);
      message.success("Role mapping added");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function removeMapping(id: number) {
    try {
      const response = await apiFetch(`/role-mappings/${id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 204) {
        const body: unknown = await response.json().catch(() => null);
        message.error(explain(body, response.status));
        return;
      }
      message.success("Role mapping deleted");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  const mappingColumns: TableColumnsType<MappingRow> = [
    { title: "LDAP group", dataIndex: "ldap_group" },
    { title: "Role", dataIndex: "role", width: 160 },
    {
      title: "Actions",
      key: "actions",
      width: 100,
      render: (_value: unknown, row) => (
        <Popconfirm
          title={`Delete mapping for ${row.ldap_group}`}
          description={`${row.ldap_group} will no longer grant the ${row.role} role.`}
          okText="Delete mapping"
          cancelText="Cancel"
          okButtonProps={{ danger: true }}
          onConfirm={() => removeMapping(row.id)}
        >
          <Button
            type="link"
            danger
            size="small"
            style={{ paddingInline: 0 }}
            aria-label={`Delete mapping for ${row.ldap_group}`}
          >
            Delete
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div style={{ padding: 16 }}>
      <Space key={formKey} style={{ marginBottom: 12 }} wrap>
        <Input
          aria-label="LDAP group"
          placeholder="LDAP group"
          maxLength={512}
          value={group}
          onChange={(event) => setGroup(event.target.value)}
          style={{ width: 280 }}
        />
        <Select<RoleName>
          aria-label="Role"
          value={role}
          options={roleOptions}
          onChange={setRole}
          style={{ width: 160 }}
        />
        <Button type="primary" loading={saving} onClick={() => void createMapping()}>
          Add mapping
        </Button>
      </Space>
      {error ? (
        <Typography.Paragraph type="danger" style={{ marginBottom: 12 }}>
          {error}
        </Typography.Paragraph>
      ) : null}
      <Table<MappingRow>
        size="middle"
        rowKey="id"
        columns={mappingColumns}
        dataSource={rows}
        loading={loading}
        pagination={false}
        locale={{ emptyText: "No LDAP group mappings yet" }}
      />
    </div>
  );
}

type WhitelistRow = { id: number; username: string };

function LoginWhitelist() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<WhitelistRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState("");
  const [saving, setSaving] = useState(false);
  const [formKey, setFormKey] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/login-whitelist");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      setRows(
        body.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const record = item as Record<string, unknown>;
          if (typeof record.id !== "number" || typeof record.username !== "string") return [];
          return [{ id: record.id, username: record.username }];
        }),
      );
    } catch (cause: unknown) {
      setRows([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function addUser() {
    const value = username.trim();
    if (!value) {
      message.error("Enter an LDAP username");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch("/login-whitelist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: value }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(
          response.status === 409 ? "This username is already on the whitelist" : explain(body, response.status),
        );
        return;
      }
      setUsername("");
      setFormKey((current) => current + 1);
      message.success("User added to the whitelist");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function removeUser(id: number) {
    try {
      const response = await apiFetch(`/login-whitelist/${id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 204) {
        const body: unknown = await response.json().catch(() => null);
        message.error(explain(body, response.status));
        return;
      }
      message.success("User removed");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  const whitelistColumns: TableColumnsType<WhitelistRow> = [
    { title: "Username", dataIndex: "username" },
    {
      title: "Actions",
      key: "actions",
      width: 100,
      render: (_value: unknown, row) => (
        <Popconfirm
          title={`Remove ${row.username} from the whitelist`}
          description={`${row.username} will not be able to sign in again. An open session stays valid until logout.`}
          okText="Remove"
          cancelText="Cancel"
          okButtonProps={{ danger: true }}
          onConfirm={() => removeUser(row.id)}
        >
          <Button
            type="link"
            danger
            size="small"
            style={{ paddingInline: 0 }}
            aria-label={`Remove ${row.username} from the whitelist`}
          >
            Remove
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div style={{ padding: 16 }}>
      <Space key={formKey} style={{ marginBottom: 12 }} wrap>
        <Input
          aria-label="LDAP username"
          placeholder="LDAP username"
          maxLength={255}
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          style={{ width: 280 }}
        />
        <Button type="primary" loading={saving} onClick={() => void addUser()}>
          Add user
        </Button>
      </Space>
      {error ? (
        <Typography.Paragraph type="danger" style={{ marginBottom: 12 }}>
          {error}
        </Typography.Paragraph>
      ) : null}
      <Table<WhitelistRow>
        size="middle"
        rowKey="id"
        columns={whitelistColumns}
        dataSource={rows}
        loading={loading}
        pagination={false}
        locale={{ emptyText: "No users yet. LDAP users cannot sign in until they are added." }}
      />
    </div>
  );
}

type PublishedTask = { id: number; name: string };
type ServiceSecret = { id: number; created_at: string; revoked_at: string | null };
type ServiceTask = { id: number; name: string };
type ServiceAccountRow = {
  id: number;
  name: string;
  client_id: string;
  enabled: boolean;
  tasks: ServiceTask[];
  secrets: ServiceSecret[];
};
type RevealedSecret = { clientId: string; clientSecret: string };

function ServiceAccounts() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<ServiceAccountRow[]>([]);
  const [tasks, setTasks] = useState<PublishedTask[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [dagIds, setDagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [accountResponse, dagResponse] = await Promise.all([
        apiFetch("/service-accounts"),
        apiFetch("/dags"),
      ]);
      const accountBody: unknown = await accountResponse.json().catch(() => null);
      const dagBody: unknown = await dagResponse.json().catch(() => null);
      if (!accountResponse.ok || !Array.isArray(accountBody)) {
        setRows([]);
        setError(explain(accountBody, accountResponse.status));
        return;
      }
      setRows(accountBody.flatMap(readAccount));
      setTasks(Array.isArray(dagBody) ? dagBody.flatMap(readPublishedTask) : []);
    } catch (cause: unknown) {
      setRows([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function createAccount() {
    const accountName = name.trim();
    if (!accountName) {
      message.error("Enter a service account name");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch("/service-accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: accountName, dag_ids: dagIds }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(
          response.status === 409 ? "A service account with this name already exists" : explain(body, response.status),
        );
        return;
      }
      const secret = readRevealed(body);
      if (secret) setRevealed(secret);
      setName("");
      setDagIds([]);
      message.success("Service account created");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function setEnabled(row: ServiceAccountRow, enabled: boolean) {
    try {
      const response = await apiFetch(`/service-accounts/${row.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function addSecret(row: ServiceAccountRow) {
    try {
      const response = await apiFetch(`/service-accounts/${row.id}/secrets`, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const secret = readRevealed(body);
      if (secret) setRevealed(secret);
      message.success("Secret added");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function revokeSecret(accountId: number, secretId: number) {
    try {
      const response = await apiFetch(`/service-accounts/${accountId}/secrets/${secretId}/revoke`, {
        method: "POST",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("Secret revoked");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  async function removeAccount(row: ServiceAccountRow) {
    try {
      const response = await apiFetch(`/service-accounts/${row.id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 204) {
        const body: unknown = await response.json().catch(() => null);
        message.error(explain(body, response.status));
        return;
      }
      message.success("Service account deleted");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  const columns: TableColumnsType<ServiceAccountRow> = [
    { title: "Name", dataIndex: "name" },
    { title: "Client ID", dataIndex: "client_id" },
    {
      title: "Tasks",
      key: "tasks",
      render: (_value: unknown, row) => (row.tasks.length ? row.tasks.map((task) => task.name).join(", ") : "None"),
    },
    {
      title: "Enabled",
      key: "enabled",
      width: 110,
      render: (_value: unknown, row) => (
        <Switch
          aria-label={`Enabled for ${row.name}`}
          checked={row.enabled}
          onChange={(checked) => void setEnabled(row, checked)}
        />
      ),
    },
    {
      title: "Secrets",
      key: "secrets",
      render: (_value: unknown, row) => (
        <div>
          {row.secrets.map((secret) => (
            <div key={secret.id} style={{ marginBottom: 4 }}>
              <span>{formatTime(secret.created_at)}</span>
              {secret.revoked_at ? (
                <span style={{ marginLeft: 8 }}>Revoked</span>
              ) : (
                <Popconfirm
                  title="Revoke this secret? It can no longer be exchanged for a token."
                  okText="Revoke"
                  cancelText="Cancel"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => revokeSecret(row.id, secret.id)}
                >
                  <Button type="link" size="small">
                    Revoke
                  </Button>
                </Popconfirm>
              )}
            </div>
          ))}
        </div>
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 180,
      render: (_value: unknown, row) => (
        <Space size={4}>
          <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => void addSecret(row)}>
            Add secret
          </Button>
          <Popconfirm
            title="Delete this service account? This removes the identity. Runs it already started stay."
            okText="Delete"
            cancelText="Cancel"
            okButtonProps={{ danger: true }}
            onConfirm={() => removeAccount(row)}
          >
            <Button type="link" danger size="small" style={{ paddingInline: 0 }}>
              Delete
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <div style={{ padding: 16 }}>
      <Typography.Paragraph style={{ marginTop: 0 }}>
        Service accounts are for external systems. They are not user accounts and have no password login. A new
        account is enabled.
      </Typography.Paragraph>
      <Typography.Paragraph type="secondary">
        Turning it off stops new tokens immediately and invalidates tokens that have not expired. The task list,
        credentials, and runs stay. Turning it back on does not issue a new secret.
      </Typography.Paragraph>
      {revealed ? (
        <Typography.Paragraph
          style={{
            background: "var(--accent-soft)",
            border: "1px solid #BFDBFE",
            borderRadius: 8,
            padding: 12,
          }}
        >
          Copy this secret now. It will not be shown again.
          <br />
          Client ID: <code>{revealed.clientId}</code>
          <br />
          Secret: <code>{revealed.clientSecret}</code>
        </Typography.Paragraph>
      ) : null}
      <Space style={{ marginBottom: 12 }} wrap>
        <Input
          aria-label="Service account name"
          placeholder="Name"
          maxLength={255}
          value={name}
          onChange={(event) => setName(event.target.value)}
          style={{ width: 240 }}
        />
        <Select
          aria-label="Tasks"
          mode="multiple"
          placeholder="Tasks"
          value={dagIds}
          options={tasks.map((task) => ({ value: task.id, label: task.name }))}
          onChange={(value) => setDagIds(value)}
          style={{ minWidth: 280 }}
        />
        <Button type="primary" loading={saving} onClick={() => void createAccount()}>
          Create service account
        </Button>
      </Space>
      {error ? (
        <Typography.Paragraph type="danger" style={{ marginBottom: 12 }}>
          {error}
        </Typography.Paragraph>
      ) : null}
      <Table<ServiceAccountRow>
        size="middle"
        rowKey="id"
        columns={columns}
        dataSource={rows}
        loading={loading}
        pagination={false}
        locale={{ emptyText: "No service accounts yet" }}
      />
    </div>
  );
}

function readAccount(item: unknown): ServiceAccountRow[] {
  if (!item || typeof item !== "object") return [];
  const record = item as Record<string, unknown>;
  if (
    typeof record.id !== "number" ||
    typeof record.name !== "string" ||
    typeof record.client_id !== "string" ||
    typeof record.enabled !== "boolean"
  ) {
    return [];
  }
  return [
    {
      id: record.id,
      name: record.name,
      client_id: record.client_id,
      enabled: record.enabled,
      tasks: Array.isArray(record.tasks) ? record.tasks.flatMap(readTask) : [],
      secrets: Array.isArray(record.secrets) ? record.secrets.flatMap(readSecret) : [],
    },
  ];
}

function readTask(item: unknown): ServiceTask[] {
  if (!item || typeof item !== "object") return [];
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "number" || typeof record.name !== "string") return [];
  return [{ id: record.id, name: record.name }];
}

function readSecret(item: unknown): ServiceSecret[] {
  if (!item || typeof item !== "object") return [];
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "number" || typeof record.created_at !== "string") return [];
  return [
    {
      id: record.id,
      created_at: record.created_at,
      revoked_at: typeof record.revoked_at === "string" ? record.revoked_at : null,
    },
  ];
}

function readPublishedTask(item: unknown): PublishedTask[] {
  if (!item || typeof item !== "object") return [];
  const record = item as Record<string, unknown>;
  if (record.published !== true || typeof record.id !== "number" || typeof record.name !== "string") return [];
  return [{ id: record.id, name: record.name }];
}

function readRevealed(body: unknown): RevealedSecret | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.client_id !== "string" || typeof record.client_secret !== "string") return null;
  return { clientId: record.client_id, clientSecret: record.client_secret };
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-US", { hour12: false });
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ marginBottom: 16 }}>
      <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16, fontWeight: 600 }}>
        {title}
      </Typography.Title>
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
    </section>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
