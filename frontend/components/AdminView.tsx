"use client";

import { Forbidden } from "@/components/Forbidden";
import { HealthProbe } from "@/components/HealthProbe";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import type { RoleName } from "@/lib/session";
import { App, Button, Input, Popconfirm, Select, Space, Table, Typography } from "antd";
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
      <Section title="API">
        <div style={{ padding: 16 }}>
          <HealthProbe />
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

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ marginBottom: 16 }}>
      <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16, fontWeight: 600 }}>
        {title}
      </Typography.Title>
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
    </section>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
