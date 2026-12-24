"use client";

import { Check, Copy } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { FoldersPanel, RolesPanel, TeamsPanel, UsersPanel } from "@/components/AdminAccessPanels";
import { AdminPluginsPanel } from "@/components/AdminPluginsPanel";
import { ApiDocsVisibilityCard } from "@/components/ApiDocsVisibilityCard";
import { BrandIconCard } from "@/components/BrandIconCard";
import { BuiltinExamplesCard } from "@/components/BuiltinExamplesCard";
import { Forbidden } from "@/components/Forbidden";
import { HealthProbe } from "@/components/HealthProbe";
import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import { SchedulerMaintenanceCard } from "@/components/SchedulerMaintenanceCard";
import { useSession } from "@/components/SessionGate";
import {
  Alert,
  App,
  Button,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Typography,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { clampPage, pageSlice } from "@/lib/pagination";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { isGlobalAdmin, managesAnyTeam, type RoleName } from "@/lib/session";
import { useTabQuery } from "@/lib/useTabQuery";

const LIST_PAGE_SIZE = 10;

function usePagedRows<T>(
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

type MappingRow = {
  id: number;
  ldap_group: string;
  role: RoleName;
};

const roleOptions = [
  { value: "viewer", label: "viewer" },
  { value: "operator", label: "operator" },
  { value: "developer", label: "developer" },
  { value: "admin", label: "admin" },
] as const;

const ADMIN_TAB_KEYS = ["users", "teams", "roles", "folders", "branding", "ldap", "api", "api-docs", "plugins", "health"] as const;

export function AdminView() {
  const [tab, selectTab] = useTabQuery(ADMIN_TAB_KEYS, "users");
  const { me, ready } = useSession();
  if (!ready) return null;
  if (!me) return <Forbidden />;
  const admin = isGlobalAdmin(me);
  const teamAdmin = managesAnyTeam(me);
  if (!admin && !teamAdmin) return <Forbidden />;

  if (!admin) {
    return (
      <div className="flex flex-col gap-4">
        <header>
          <Typography.Title level={4} className="m-0 text-xl">
            Team administration
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mt-1.5 mb-0">
            You manage membership of the teams where you are a team admin. Folder access, task
            access, roles, and global settings stay with a global admin.
          </Typography.Paragraph>
        </header>
        <Section title="My teams" description="Add or remove teammates, including an LDAP username before first sign-in.">
          <TeamsPanel canCreate={false} />
        </Section>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <header>
          <Typography.Title level={4} className="m-0 text-xl">
            Admin
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mt-1.5 mb-0">
            Strict allow-list: a global admin sees every task; everyone else needs a task or folder
            ACL grant. Teams, folders, roles, and ACLs are managed here.
          </Typography.Paragraph>
        </header>
        <Link
          href="/audit"
          className="inline-flex h-8 shrink-0 items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-fg-secondary outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          Audit log
        </Link>
      </div>
      <Tabs
        keepMounted
        activeKey={tab}
        onChange={(key) => selectTab(key as (typeof ADMIN_TAB_KEYS)[number])}
        items={[
          {
            key: "users",
            label: "Identities",
            children: (
              <div className="flex flex-col gap-4">
                <Section
                  title="Users"
                  description="Local accounts and LDAP identities in one directory. Enabled applies to both sources; login timestamps are shown in Macau time."
                >
                  <UsersPanel />
                </Section>
                <Section
                  title="Login whitelist"
                  description="An LDAP identity may also sign in when a team or ACL pre-provisions it. This list is the legacy path."
                >
                  <LoginWhitelist />
                </Section>
              </div>
            ),
          },
          {
            key: "teams",
            label: "Teams",
            children: (
              <Section
                title="Teams"
                description="Team admins manage their own membership only. A team ACL is written by a global admin."
              >
                <TeamsPanel canCreate />
              </Section>
            ),
          },
          {
            key: "roles",
            label: "Roles",
            children: (
              <Section
                title="Custom roles"
                description="Eight atomic permissions. The four system roles are protected."
              >
                <RolesPanel canManage />
              </Section>
            ),
          },
          {
            key: "folders",
            label: "Folders",
            children: (
              <div className="flex flex-col gap-4">
                <BuiltinExamplesCard />
                <Section
                  title="Task folders"
                  description="A task belongs to at most one folder. Folder ACLs grant roles to users and teams."
                >
                  <FoldersPanel canManage />
                </Section>
              </div>
            ),
          },
          {
            key: "branding",
            label: "Branding",
            children: <BrandIconCard />,
          },
          {
            key: "ldap",
            label: "LDAP Mapping",
            children: (
              <Section
                title="LDAP group mappings"
                description="A directory group grants exactly one role. Groups without a mapping are denied by default."
              >
                <RoleMappings />
              </Section>
            ),
          },
          {
            key: "api",
            label: "API Clients",
            children: (
              <Section
                title="API clients"
                description="Service accounts for external systems. They have no password login and only reach the tasks bound to them."
              >
                <ServiceAccounts />
              </Section>
            ),
          },
          {
            key: "api-docs",
            label: "API Docs",
            children: <ApiDocsVisibilityCard />,
          },
          {
            key: "plugins",
            label: "Plugins",
            children: (
              <Section
                title="Custom operator plugins"
                description="Read-only Python files mounted from TASKOPS_PLUGINS_DIR. A failed file is isolated and shown as an error card; a reload picks up new, changed, and removed operators immediately."
              >
                <AdminPluginsPanel />
              </Section>
            ),
          },
          {
            key: "health",
            label: "System Health",
            children: (
              <div className="flex flex-col gap-4">
                <SchedulerMaintenanceCard />
                <Section title="API health" description="A live request from this browser through the BFF.">
                  <div className="p-4">
                    <HealthProbe />
                  </div>
                </Section>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}

function RoleMappings() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<MappingRow[]>(
    () => getQueryCache<MappingRow[]>("admin:role-mappings") ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(
    () => getQueryCache<MappingRow[]>("admin:role-mappings") === undefined,
  );
  const [group, setGroup] = useState("");
  const [role, setRole] = useState<RoleName>("viewer");
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("admin:role-mappings") === undefined) setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/role-mappings");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        invalidateQueryCacheForStatus("admin:role-mappings", response.status);
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      const next: MappingRow[] = body.flatMap((item) => {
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
      });
      setQueryCache("admin:role-mappings", next, { epoch });
      setRows(next);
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

  function openCreateMapping() {
    setGroup("");
    setRole("viewer");
    setCreateOpen(true);
  }

  async function createMapping() {
    const ldapGroup = group.trim();
    if (!ldapGroup) {
      message.error("Enter an LDAP group");
      return;
    }
    if (saving) return;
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
      message.success("Role mapping added");
      setGroup("");
      setRole("viewer");
      setCreateOpen(false);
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
          <Button type="link" danger size="small" className="px-0" aria-label={`Delete mapping for ${row.ldap_group}`}>
            Delete
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div className="p-4">
      <div className="mb-3 flex justify-end">
        <Button type="primary" onClick={openCreateMapping}>
          + Add mapping
        </Button>
      </div>
      {error ? (
        <Typography.Paragraph type="danger" className="mb-3">
          {error}
        </Typography.Paragraph>
      ) : null}
      <div className="overflow-hidden rounded-lg border border-border">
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
      <Modal
        title="Add LDAP mapping"
        open={createOpen}
        okText="Add mapping"
        cancelText="Cancel"
        confirmLoading={saving}
        onCancel={() => {
          if (saving) return;
          setCreateOpen(false);
          setGroup("");
          setRole("viewer");
        }}
        onOk={() => void createMapping()}
        destroyOnHidden
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createMapping();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            LDAP group
            <Input
              aria-label="LDAP group"
              autoFocus
              maxLength={512}
              placeholder="LDAP group"
              value={group}
              onChange={(event) => setGroup(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            Role
            <Select<RoleName>
              aria-label="Role"
              value={role}
              options={roleOptions}
              onChange={setRole}
              style={{ width: "100%" }}
            />
          </label>
        </form>
      </Modal>
    </div>
  );
}

type WhitelistRow = { id: number; username: string };

function LoginWhitelist() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<WhitelistRow[]>(
    () => getQueryCache<WhitelistRow[]>("admin:login-whitelist") ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(
    () => getQueryCache<WhitelistRow[]>("admin:login-whitelist") === undefined,
  );
  const [username, setUsername] = useState("");
  const [saving, setSaving] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("admin:login-whitelist") === undefined) setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/login-whitelist");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        invalidateQueryCacheForStatus("admin:login-whitelist", response.status);
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      const next = body.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const record = item as Record<string, unknown>;
        if (typeof record.id !== "number" || typeof record.username !== "string") return [];
        return [{ id: record.id, username: record.username }];
      });
      setQueryCache("admin:login-whitelist", next, { epoch });
      setRows(next);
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
      width: 120,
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
            className="px-0"
            aria-label={`Remove ${row.username} from the whitelist`}
          >
            Remove
          </Button>
        </Popconfirm>
      ),
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    rows,
    query,
    (row, needle) => row.username.toLowerCase().includes(needle),
  );

  return (
    <div className="p-4">
      <Space key={formKey} className="mb-3" wrap>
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
        <Typography.Paragraph type="danger" className="mb-3">
          {error}
        </Typography.Paragraph>
      ) : null}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ListSearch label="Search whitelist" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {rows.length}
        </span>
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
        <Table<WhitelistRow>
          size="middle"
          rowKey="id"
          columns={whitelistColumns}
          dataSource={visible}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: query.trim()
              ? "No whitelist entries match this search"
              : "No users yet. LDAP users cannot sign in until they are added.",
          }}
        />
        <ListPager
          page={page}
          total={filtered.length}
          pageSize={LIST_PAGE_SIZE}
          disabled={false}
          onChange={setPage}
        />
      </div>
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
type RevealedSecret = { clientId: string; clientSecret: string; account: string };

function ServiceAccounts() {
  const { message, modal } = App.useApp();
  const [rows, setRows] = useState<ServiceAccountRow[]>(
    () => getQueryCache<ServiceAccountRow[]>("admin:service-accounts") ?? [],
  );
  const [tasks, setTasks] = useState<PublishedTask[]>(
    () => getQueryCache<PublishedTask[]>("dags:list") ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(
    () => getQueryCache<ServiceAccountRow[]>("admin:service-accounts") === undefined,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [dagIds, setDagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);
  const [query, setQuery] = useState("");
  const [taskAccount, setTaskAccount] = useState<ServiceAccountRow | null>(null);
  const [taskDraft, setTaskDraft] = useState<number[]>([]);
  const [savingTasks, setSavingTasks] = useState(false);

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("admin:service-accounts") === undefined) setLoading(true);
    setError(null);
    try {
      const [accountResponse, dagResponse] = await Promise.all([
        apiFetch("/service-accounts"),
        apiFetch("/dags"),
      ]);
      const accountBody: unknown = await accountResponse.json().catch(() => null);
      const dagBody: unknown = await dagResponse.json().catch(() => null);
      if (!accountResponse.ok || !Array.isArray(accountBody)) {
        invalidateQueryCacheForStatus("admin:service-accounts", accountResponse.status);
        setRows([]);
        setError(explain(accountBody, accountResponse.status));
        return;
      }
      const nextAccounts = accountBody.flatMap(readAccount);
      const nextTasks = dagResponse.ok && Array.isArray(dagBody) ? dagBody.flatMap(readPublishedTask) : [];
      setQueryCache("admin:service-accounts", nextAccounts, { epoch });
      setRows(nextAccounts);
      if (dagResponse.ok && Array.isArray(dagBody)) {
        setQueryCache("dags:list", dagBody, { epoch });
      }
      setTasks(nextTasks);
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
      const secret = readRevealed(body, accountName);
      if (secret) setRevealed(secret);
      setName("");
      setDagIds([]);
      setCreateOpen(false);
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
      message.success(enabled ? `${row.name} enabled` : `${row.name} disabled`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  function confirmToggle(row: ServiceAccountRow, enabled: boolean) {
    const bound = taskNames(row);
    if (enabled) {
      void setEnabled(row, true);
      return;
    }
    modal.confirm({
      title: `Disable ${row.name}?`,
      content: (
        <div className="flex flex-col gap-2">
          <span>
            New tokens are rejected immediately and tokens that have not expired are invalidated.
            {bound ? ` Bound tasks stay in place: ${bound}.` : " This client has no bound tasks."}
          </span>
          <span>Runs already started are not cancelled.</span>
        </div>
      ),
      okText: "Disable client",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => setEnabled(row, false),
    });
  }

  async function addSecret(row: ServiceAccountRow) {
    try {
      const response = await apiFetch(`/service-accounts/${row.id}/secrets`, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const secret = readRevealed(body, row.name);
      if (secret) setRevealed(secret);
      message.success("Secret rotated. Copy it before closing the card.");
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

  function confirmDelete(row: ServiceAccountRow) {
    const bound = taskNames(row);
    modal.confirm({
      title: `Delete ${row.name}?`,
      content: (
        <div className="flex flex-col gap-2">
          <span>This removes the identity and its remaining secrets. The client ID stops working immediately.</span>
          <span>
            {bound ? `Bound tasks are not deleted: ${bound}.` : "This client has no bound tasks."} Runs it
            already started stay.
          </span>
        </div>
      ),
      okText: "Delete client",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => removeAccount(row),
    });
  }

  function editTasks(row: ServiceAccountRow) {
    setTaskAccount(row);
    setTaskDraft(row.tasks.map((task) => task.id));
  }

  async function saveTasks() {
    if (!taskAccount) return;
    setSavingTasks(true);
    try {
      const response = await apiFetch(`/service-accounts/${taskAccount.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dag_ids: taskDraft }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("Allowed tasks updated");
      setTaskAccount(null);
      await load();
    } finally {
      setSavingTasks(false);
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
        <div className="flex items-center gap-2">
          <Switch
            aria-label={`Enabled for ${row.name}`}
            checked={row.enabled}
            onChange={(checked) => confirmToggle(row, checked)}
          />
          <span className={row.enabled ? "text-xs text-emerald-600 dark:text-emerald-400" : "text-xs text-fg-muted"}>
            {row.enabled ? "On" : "Off"}
          </span>
        </div>
      ),
    },
    {
      title: "Secrets",
      key: "secrets",
      render: (_value: unknown, row) => (
        <div className="flex flex-col gap-1">
          {row.secrets.map((secret) => (
            <div key={secret.id} className="flex items-center gap-2 text-xs">
              <span>{formatTime(secret.created_at)}</span>
              {secret.revoked_at ? (
                <span className="text-fg-muted">Revoked</span>
              ) : (
                <Popconfirm
                  title="Revoke this secret?"
                  description="It can no longer be exchanged for a token. Other secrets on this client keep working."
                  okText="Revoke"
                  cancelText="Cancel"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => revokeSecret(row.id, secret.id)}
                >
                  <Button type="link" size="small" className="px-0">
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
      width: 190,
      render: (_value: unknown, row) => (
        <Space size={4}>
          <Button type="link" size="small" className="px-0" onClick={() => editTasks(row)}>
            Tasks
          </Button>
          <Button type="link" size="small" className="px-0" onClick={() => void addSecret(row)}>
            Add secret
          </Button>
          <Button type="link" danger size="small" className="px-0" onClick={() => confirmDelete(row)}>
            Delete
          </Button>
        </Space>
      ),
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    rows,
    query,
    (row, needle) =>
      row.name.toLowerCase().includes(needle) ||
      row.client_id.toLowerCase().includes(needle) ||
      row.tasks.some((task) => task.name.toLowerCase().includes(needle)),
  );

  return (
    <div className="p-4">
      {revealed ? <SecretCard secret={revealed} onClose={() => setRevealed(null)} /> : null}
      {error ? (
        <Typography.Paragraph type="danger" className="mb-3">
          {error}
        </Typography.Paragraph>
      ) : null}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ListSearch label="Search service accounts" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {rows.length}
        </span>
        <Button
          type="primary"
          className="ml-auto"
          onClick={() => setCreateOpen(true)}
        >
          + Create service account
        </Button>
      </div>
      <Modal
        title="Create service account"
        open={createOpen}
        okText="Create service account"
        cancelText="Cancel"
        confirmLoading={saving}
        onCancel={() => {
          if (!saving) setCreateOpen(false);
        }}
        onOk={() => void createAccount()}
        destroyOnHidden
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createAccount();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            Name
            <Input
              aria-label="Service account name"
              placeholder="Name"
              maxLength={255}
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            Allowed tasks
            <Select<number>
              aria-label="Tasks"
              mode="multiple"
              showSearch
              placeholder="Tasks"
              value={dagIds}
              options={tasks.map((task) => ({ value: task.id, label: task.name }))}
              onChange={(value) => setDagIds(Array.isArray(value) ? value : [])}
              style={{ width: "100%" }}
            />
          </label>
        </form>
      </Modal>
      <div className="overflow-hidden rounded-lg border border-border">
        <Table<ServiceAccountRow>
          size="middle"
          rowKey="id"
          columns={columns}
          dataSource={visible}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: query.trim()
              ? "No service accounts match this search"
              : "No service accounts yet",
          }}
        />
        <ListPager
          page={page}
          total={filtered.length}
          pageSize={LIST_PAGE_SIZE}
          disabled={false}
          onChange={setPage}
        />
      </div>
      <Modal
        title={taskAccount ? `Allowed tasks for ${taskAccount.name}` : "Allowed tasks"}
        open={taskAccount !== null}
        okText="Save"
        cancelText="Cancel"
        confirmLoading={savingTasks}
        onCancel={() => {
          if (!savingTasks) setTaskAccount(null);
        }}
        onOk={() => void saveTasks()}
      >
        <Select<number>
          aria-label="Allowed tasks"
          mode="multiple"
          style={{ width: "100%" }}
          placeholder="Choose published tasks"
          value={taskDraft}
          options={tasks.map((task) => ({ value: task.id, label: task.name }))}
          onChange={setTaskDraft}
        />
      </Modal>
    </div>
  );
}

function SecretCard({ secret, onClose }: { secret: RevealedSecret; onClose: () => void }) {
  const [copied, setCopied] = useState<"client" | "secret" | null>(null);

  async function copy(kind: "client" | "secret", value: string) {
    const ok = await copyText(value);
    if (!ok) return;
    setCopied(kind);
    window.setTimeout(() => setCopied((current) => (current === kind ? null : current)), 1600);
  }

  return (
    <Alert
      type="warning"
      showIcon
      className="mb-3"
      title={`Secret created for ${secret.account}`}
      description={
        <div className="flex flex-col gap-3">
          <span>
            Copy this secret now. It is shown once: after this card is closed, it cannot be viewed again.
            Rotating the secret does not restore the previous one.
          </span>
          <div className="flex flex-col gap-2">
            <SecretRow label="Client ID" value={secret.clientId} copied={copied === "client"} onCopy={() => void copy("client", secret.clientId)} />
            <SecretRow label="Client secret" value={secret.clientSecret} copied={copied === "secret"} onCopy={() => void copy("secret", secret.clientSecret)} />
          </div>
          <div className="flex justify-end">
            <Button type="primary" size="small" onClick={onClose}>
              I saved it
            </Button>
          </div>
        </div>
      }
    />
  );
}

function SecretRow({
  label,
  value,
  copied,
  onCopy,
}: {
  label: string;
  value: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-2">
      <span className="w-24 shrink-0 text-xs text-fg-muted">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{value}</code>
      <Button size="small" icon={copied ? <Check /> : <Copy />} onClick={onCopy} aria-label={`Copy ${label}`}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

function taskNames(row: ServiceAccountRow): string {
  return row.tasks.map((task) => task.name).join(", ");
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

function readRevealed(body: unknown, account: string): RevealedSecret | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.client_id !== "string" || typeof record.client_secret !== "string") return null;
  return { clientId: record.client_id, clientSecret: record.client_secret, account: String(record.name ?? account) };
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-US", { hour12: false });
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div>
        <Typography.Title level={5} className="m-0 text-base">
          {title}
        </Typography.Title>
        {description ? (
          <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-xs">
            {description}
          </Typography.Paragraph>
        ) : null}
      </div>
      <div className="overflow-hidden rounded-lg border border-border bg-surface">{children}</div>
    </section>
  );
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
