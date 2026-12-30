"use client";

import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { FoldersPanel, RolesPanel, TeamsPanel, UsersPanel } from "@/components/AdminAccessPanels";
import { AdminPluginsPanel } from "@/components/AdminPluginsPanel";
import { ApiDocsVisibilityCard } from "@/components/ApiDocsVisibilityCard";
import { AuditView } from "@/components/AuditView";
import { BrandIconCard } from "@/components/BrandIconCard";
import { BuiltinExamplesCard } from "@/components/BuiltinExamplesCard";
import { WorkspaceIdentityCard } from "@/components/WorkspaceIdentityCard";
import { Forbidden } from "@/components/Forbidden";
import { HealthProbe, OracleDriverStatus } from "@/components/HealthProbe";
import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import { SchedulerMaintenanceCard } from "@/components/SchedulerMaintenanceCard";
import { useSession } from "@/components/SessionGate";
import {
  App,
  Button,
  Checkbox,
  Input,
  Modal,
  Popconfirm,
  RowActionsMenu,
  Select,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import { PERMISSION_GROUPS, taskAccessBadge } from "@/lib/adminAccess";
import { apiFetch } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { clampPage, pageSlice } from "@/lib/pagination";
import { formatInMacau } from "@/lib/runDisplay";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { isGlobalAdmin, managesAnyTeam } from "@/lib/session";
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

const ADMIN_TAB_KEYS = [
  "users",
  "teams",
  "roles",
  "folders",
  "appearance",
  "api",
  "api-docs",
  "plugins",
  "audit",
  "health",
] as const;

const ADMIN_TAB_ALIASES = {
  ldap: "users",
  allowlist: "users",
  "ldap-allowlist": "users",
  branding: "appearance",
} as const satisfies Record<string, (typeof ADMIN_TAB_KEYS)[number]>;

export function AdminView() {
  const [tab, selectTab] = useTabQuery(ADMIN_TAB_KEYS, "users", ADMIN_TAB_ALIASES);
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
        </header>
        <Section title="My teams">
          <TeamsPanel canCreate={false} />
        </Section>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <header>
        <Typography.Title level={4} className="m-0 text-xl">
          Admin
        </Typography.Title>
      </header>
      <Tabs
        keepMounted
        activeKey={tab}
        onChange={(key) => selectTab(key as (typeof ADMIN_TAB_KEYS)[number])}
        items={[
          {
            key: "users",
            label: "Users",
            children: (
              <Section
                title="Users directory"
                description="Local accounts, LDAP identities, and pending LDAP allowlist entries. Login timestamps are shown in Macau time."
              >
                <UsersPanel />
              </Section>
            ),
          },
          {
            key: "teams",
            label: "Teams",
            children: (
              <Section title="Teams">
                <TeamsPanel canCreate />
              </Section>
            ),
          },
          {
            key: "roles",
            label: "Roles",
            children: (
              <Section
                title="System and custom roles"
                description="Four built-in system roles (Viewer, Runner, Operator, and Editor) plus any custom roles you add. System roles can be customized or reset to defaults; custom roles can be deleted."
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
                <Section title="Task folders">
                  <FoldersPanel canManage />
                </Section>
              </div>
            ),
          },
          {
            key: "appearance",
            label: "Appearance",
            children: (
              <div className="flex flex-col gap-4">
                <BrandIconCard />
                <WorkspaceIdentityCard />
              </div>
            ),
          },
          {
            key: "api",
            label: "API Clients",
            children: (
              <Section title="API clients">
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
              <Section title="Custom operator plugins">
                <AdminPluginsPanel />
              </Section>
            ),
          },
          {
            key: "audit",
            label: "Audit Log",
            children: <AuditView embedded active={tab === "audit"} />,
          },
          {
            key: "health",
            label: "System Health",
            children: (
              <div className="flex flex-col gap-4">
                <SchedulerMaintenanceCard />
                <Section title="API health">
                  <div className="flex flex-col gap-3 p-4">
                    <HealthProbe />
                    <OracleDriverStatus />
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

type PublishedTask = { id: number; name: string };
type ServiceSecret = { id: number; created_at: string; revoked_at: string | null };
type ServiceTask = { id: number; name: string };
type ServiceAccountRow = {
  id: number;
  name: string;
  client_id: string;
  enabled: boolean;
  role_id: number;
  role_name: string;
  role_permissions: string[];
  tasks: ServiceTask[];
  secrets: ServiceSecret[];
};
type RoleOption = {
  id: number;
  name: string;
  permissions: string[];
  is_system?: boolean;
};
type RevealedSecret = { clientSecret: string; account: string };

const PERMISSION_LABELS: Record<string, string> = Object.fromEntries(
  PERMISSION_GROUPS.flatMap((group) => group.permissions.map(([key, label]) => [key, label])),
);

function permissionLabel(key: string): string {
  return PERMISSION_LABELS[key] ?? key;
}

function defaultRoleId(roles: RoleOption[]): number | null {
  return roles.find((role) => role.name === "Runner")?.id ?? roles[0]?.id ?? null;
}

function RolePermissionPreview({ permissions }: { permissions: string[] }) {
  return (
    <div
      className="flex min-h-8 flex-wrap items-center gap-1.5 rounded-md border border-border bg-surface-2/50 px-2.5 py-1.5"
      data-testid="role-permission-preview"
      aria-label="Role permissions preview"
    >
      {permissions.length === 0 ? (
        <span className="text-xs text-fg-muted">No permissions</span>
      ) : (
        permissions.map((permission) => (
          <Tag key={permission} color="blue">
            {permissionLabel(permission)}
          </Tag>
        ))
      )}
    </div>
  );
}

function RoleSelectField({
  roles,
  value,
  onChange,
}: {
  roles: RoleOption[];
  value: number | null;
  onChange: (next: number) => void;
}) {
  const selected = roles.find((role) => role.id === value) ?? null;
  return (
    <div className="flex flex-col gap-1.5 text-xs text-fg-secondary">
      <span>Role</span>
      <Select<number>
        aria-label="Role"
        value={value ?? undefined}
        placeholder={roles.length === 0 ? "Loading roles…" : "Select a role"}
        options={roles.map((role) => ({
          value: role.id,
          label: role.is_system ? `${role.name} (System)` : role.name,
        }))}
        onChange={(next) => {
          if (typeof next === "number") onChange(next);
        }}
      />
      <RolePermissionPreview permissions={selected?.permissions ?? []} />
    </div>
  );
}

function TaskAccessPicker({
  tasks,
  value,
  onChange,
}: {
  tasks: PublishedTask[];
  value: number[];
  onChange: (next: number[]) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return tasks;
    return tasks.filter((task) => task.name.toLowerCase().includes(needle));
  }, [query, tasks]);

  function toggle(id: number, checked: boolean) {
    if (checked) {
      onChange(value.includes(id) ? value : [...value, id]);
    } else {
      onChange(value.filter((item) => item !== id));
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Input
        aria-label="Search tasks"
        placeholder="Search tasks"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <span className="tabular-nums">{value.length} selected</span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            type="text"
            size="small"
            onClick={() => onChange(Array.from(new Set([...value, ...tasks.map((task) => task.id)])))}
          >
            Select all
          </Button>
          <Button type="text" size="small" onClick={() => onChange([])}>
            Clear
          </Button>
        </div>
      </div>
      <div
        data-testid="task-access-list"
        className="h-64 overflow-y-auto rounded-md border border-border bg-surface p-2"
      >
        {filtered.length === 0 ? (
          <div className="px-1 py-8 text-center text-xs text-fg-muted">
            No tasks match this search
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {filtered.map((task) => (
              <Checkbox
                key={task.id}
                checked={value.includes(task.id)}
                onChange={(event) => toggle(task.id, event.target.checked)}
                className="w-full rounded px-1.5 py-1 hover:bg-surface-2"
              >
                <span className="min-w-0 flex-1 truncate text-xs">{task.name}</span>
              </Checkbox>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function ServiceAccounts() {
  const { message, modal } = App.useApp();
  const [rows, setRows] = useState<ServiceAccountRow[]>(
    () => getQueryCache<ServiceAccountRow[]>("admin:service-accounts") ?? [],
  );
  const [tasks, setTasks] = useState<PublishedTask[]>(
    () => getQueryCache<PublishedTask[]>("dags:list") ?? [],
  );
  const [roles, setRoles] = useState<RoleOption[]>(
    () => getQueryCache<RoleOption[]>("admin:roles") ?? [],
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(
    () => getQueryCache<ServiceAccountRow[]>("admin:service-accounts") === undefined,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [dagIds, setDagIds] = useState<number[]>([]);
  const [createRoleId, setCreateRoleId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);
  const [query, setQuery] = useState("");
  const [taskAccount, setTaskAccount] = useState<ServiceAccountRow | null>(null);
  const [taskDraft, setTaskDraft] = useState<number[]>([]);
  const [taskRoleId, setTaskRoleId] = useState<number | null>(null);
  const [savingTasks, setSavingTasks] = useState(false);
  const [managingSecretsAccountId, setManagingSecretsAccountId] = useState<number | null>(null);
  const [showRevokedSecrets, setShowRevokedSecrets] = useState(false);
  const managingAccount = useMemo(
    () =>
      managingSecretsAccountId === null
        ? null
        : (rows.find((row) => row.id === managingSecretsAccountId) ?? null),
    [managingSecretsAccountId, rows],
  );

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("admin:service-accounts") === undefined) setLoading(true);
    setError(null);
    try {
      const [accountResponse, dagResponse, roleResponse] = await Promise.all([
        apiFetch("/service-accounts"),
        apiFetch("/dags"),
        apiFetch("/roles"),
      ]);
      const accountBody: unknown = await accountResponse.json().catch(() => null);
      const dagBody: unknown = await dagResponse.json().catch(() => null);
      const roleBody: unknown = await roleResponse.json().catch(() => null);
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
      if (roleResponse.ok && Array.isArray(roleBody)) {
        const nextRoles = (roleBody as RoleOption[]).filter(
          (role) =>
            role &&
            typeof role.id === "number" &&
            typeof role.name === "string" &&
            Array.isArray(role.permissions),
        );
        setQueryCache("admin:roles", roleBody, { epoch });
        setRoles(nextRoles);
        setCreateRoleId((current) => current ?? defaultRoleId(nextRoles));
      }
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
    const chosenRoleId = createRoleId ?? defaultRoleId(roles);
    if (chosenRoleId === null) {
      message.error("Select a role");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch("/service-accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: accountName, dag_ids: dagIds, role_id: chosenRoleId }),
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
      setCreateRoleId(defaultRoleId(roles));
      setCreateOpen(false);
      message.success("Service account created");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function copyClientId(row: ServiceAccountRow) {
    const ok = await copyText(row.client_id);
    if (ok) {
      message.success("Client ID copied");
    } else {
      message.error("Could not copy Client ID");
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
      message.success("Secret rotated. Copy it before closing the dialog.");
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
    setTaskRoleId(row.role_id);
  }

  async function saveTasks() {
    if (!taskAccount) return;
    setSavingTasks(true);
    try {
      const response = await apiFetch(`/service-accounts/${taskAccount.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dag_ids: taskDraft,
          role_id: taskRoleId ?? taskAccount.role_id,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("API client updated");
      setTaskAccount(null);
      await load();
    } finally {
      setSavingTasks(false);
    }
  }

  const columns: TableColumnsType<ServiceAccountRow> = [
    { title: "Name", dataIndex: "name" },
    {
      title: "Role",
      key: "role",
      width: 170,
      render: (_value: unknown, row) => (
        <Tooltip
          title={
            row.role_permissions.length === 0
              ? "No permissions"
              : `Permissions: ${row.role_permissions.map(permissionLabel).join(", ")}`
          }
        >
          <span data-testid={`client-role-${row.name}`}>
            <Tag color="blue">{row.role_name || "—"}</Tag>
          </span>
        </Tooltip>
      ),
    },
    {
      title: "Client ID",
      key: "client_id",
      render: (_value: unknown, row) => (
        <div className="flex min-w-0 items-center gap-1.5">
          <Tooltip title={row.client_id}>
            <span className="block max-w-[220px] truncate font-mono text-xs">
              {row.client_id}
            </span>
          </Tooltip>
          <Button
            type="text"
            size="small"
            className="h-7 w-7 shrink-0 px-0"
            icon={<Copy />}
            aria-label={`Copy Client ID for ${row.name}`}
            title="Copy Client ID"
            onClick={() => void copyClientId(row)}
          />
        </div>
      ),
    },
    {
      title: "Tasks Access",
      key: "tasks",
      render: (_value: unknown, row) => (
        <Tooltip
          title={
            row.tasks.length === 0
              ? "No tasks assigned"
              : row.tasks.map((task) => task.name).join(", ")
          }
        >
          <span>
            <Tag color={row.tasks.length > 0 ? "blue" : "default"}>
              {taskAccessBadge(row.tasks.length)}
            </Tag>
          </span>
        </Tooltip>
      ),
    },
    {
      title: "Enabled",
      key: "enabled",
      width: 100,
      render: (_value: unknown, row) => (
        <Switch
          aria-label={`Enabled for ${row.name}`}
          checked={row.enabled}
          onChange={(checked) => confirmToggle(row, checked)}
        />
      ),
    },
    {
      title: "Secrets",
      key: "secrets",
      width: 190,
      render: (_value: unknown, row) => {
        const activeCount = row.secrets.filter((secret) => !secret.revoked_at).length;
        const revokedCount = row.secrets.length - activeCount;
        return row.secrets.length === 0 ? (
          <span className="text-xs text-fg-muted">No secrets</span>
        ) : (
          <Tag color={activeCount > 0 ? "green" : "default"}>
            {activeCount} active{revokedCount > 0 ? ` · ${revokedCount} revoked` : ""}
          </Tag>
        );
      },
    },
    {
      title: "Actions",
      key: "actions",
      width: 72,
      align: "right",
      className: "px-3",
      render: (_value: unknown, row) => (
        <RowActionsMenu
          label={`Actions for ${row.name}`}
          items={[
            { key: "edit-tasks", label: "Edit tasks", onSelect: () => editTasks(row) },
            {
              key: "manage-secrets",
              label: "Manage secrets",
              onSelect: () => {
                setShowRevokedSecrets(false);
                setManagingSecretsAccountId(row.id);
              },
            },
            { key: "add-secret", label: "Add secret", onSelect: () => void addSecret(row) },
            {
              key: "delete",
              label: "Delete",
              danger: true,
              onSelect: () => confirmDelete(row),
            },
          ]}
        />
      ),
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    rows,
    query,
    (row, needle) =>
      row.name.toLowerCase().includes(needle) ||
      row.client_id.toLowerCase().includes(needle) ||
      row.role_name.toLowerCase().includes(needle) ||
      row.tasks.some((task) => task.name.toLowerCase().includes(needle)),
  );

  const activeSecrets = managingAccount
    ? managingAccount.secrets.filter((secret) => !secret.revoked_at)
    : [];
  const revokedSecrets = managingAccount
    ? managingAccount.secrets.filter((secret) => Boolean(secret.revoked_at))
    : [];

  return (
    <div className="p-4">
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
          onClick={() => {
            setName("");
            setDagIds([]);
            setCreateRoleId(defaultRoleId(roles));
            setCreateOpen(true);
          }}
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
        width={560}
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
          <RoleSelectField
            roles={roles}
            value={createRoleId ?? defaultRoleId(roles)}
            onChange={setCreateRoleId}
          />
          <div className="flex flex-col gap-1 text-xs text-fg-secondary">
            <span>Tasks access</span>
            <TaskAccessPicker tasks={tasks} value={dagIds} onChange={setDagIds} />
          </div>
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
        title={taskAccount ? `Edit API client · ${taskAccount.name}` : "Edit API client"}
        open={taskAccount !== null}
        okText="Save"
        cancelText="Cancel"
        confirmLoading={savingTasks}
        width={560}
        onCancel={() => {
          if (!savingTasks) setTaskAccount(null);
        }}
        onOk={() => void saveTasks()}
        destroyOnHidden
      >
        <div className="flex flex-col gap-4">
          <RoleSelectField
            roles={roles}
            value={taskRoleId ?? taskAccount?.role_id ?? defaultRoleId(roles)}
            onChange={setTaskRoleId}
          />
          <div className="flex flex-col gap-1 text-xs text-fg-secondary">
            <span>Tasks access</span>
            <TaskAccessPicker
              key={taskAccount?.id ?? "closed"}
              tasks={tasks}
              value={taskDraft}
              onChange={setTaskDraft}
            />
          </div>
        </div>
      </Modal>
      <Modal
        title={managingAccount ? `Manage secrets · ${managingAccount.name}` : "Manage secrets"}
        open={managingAccount !== null && revealed === null}
        width={560}
        onCancel={() => setManagingSecretsAccountId(null)}
        footer={
          <Button onClick={() => setManagingSecretsAccountId(null)}>
            Done
          </Button>
        }
        destroyOnHidden
      >
        {managingAccount ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-fg-muted tabular-nums">
                {activeSecrets.length} active
                {revokedSecrets.length > 0 ? ` · ${revokedSecrets.length} revoked` : ""}
              </span>
              <Button type="primary" size="small" onClick={() => void addSecret(managingAccount)}>
                + Add secret
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-fg-secondary">Active secrets</div>
              {activeSecrets.length === 0 ? (
                <div className="rounded-lg border border-border px-3 py-4 text-center text-xs text-fg-muted">
                  No active secrets
                </div>
              ) : (
                <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                  {activeSecrets.map((secret) => (
                    <div
                      key={secret.id}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <Tag color="green">Active</Tag>
                        <span className="tabular-nums text-foreground">
                          Created {formatInMacau(secret.created_at)}
                        </span>
                      </div>
                      <Popconfirm
                        title="Revoke this secret?"
                        description="It can no longer be exchanged for a token. Other secrets on this client keep working."
                        okText="Revoke"
                        cancelText="Cancel"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => revokeSecret(managingAccount.id, secret.id)}
                      >
                        <Button type="link" danger size="small" className="px-0">
                          Revoke
                        </Button>
                      </Popconfirm>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {revokedSecrets.length > 0 ? (
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  aria-expanded={showRevokedSecrets}
                  className="flex w-fit items-center gap-1.5 text-xs font-medium text-fg-muted hover:text-foreground"
                  onClick={() => setShowRevokedSecrets((current) => !current)}
                >
                  {showRevokedSecrets ? "Hide" : "Show"} revoked ({revokedSecrets.length})
                </button>
                {showRevokedSecrets ? (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface-2/40">
                    {revokedSecrets.map((secret) => (
                      <div
                        key={secret.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-fg-muted"
                      >
                        <div className="flex items-center gap-2">
                          <Tag>Revoked</Tag>
                          <span className="tabular-nums">Created {formatInMacau(secret.created_at)}</span>
                        </div>
                        {secret.revoked_at ? (
                          <span className="tabular-nums">Revoked {formatInMacau(secret.revoked_at)}</span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
      {revealed ? <SecretModal secret={revealed} onClose={() => setRevealed(null)} /> : null}
    </div>
  );
}

function SecretModal({ secret, onClose }: { secret: RevealedSecret; onClose: () => void }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    const ok = await copyText(secret.clientSecret);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <Modal
      open
      title={`Secret created for ${secret.account}`}
      closable={false}
      keyboard={false}
      mask={{ closable: false }}
      width={560}
      footer={
        <Button type="primary" onClick={onClose}>
          I saved it
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <Typography.Paragraph type="warning" className="m-0 text-sm">
          Copy this secret now. It is shown once: after this dialog is closed, it cannot be viewed
          again. Rotating the secret does not restore the previous one.
        </Typography.Paragraph>
        <SecretRow
          label="Client secret"
          value={secret.clientSecret}
          copied={copied}
          onCopy={() => void copy()}
        />
      </div>
    </Modal>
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
      role_id: typeof record.role_id === "number" ? record.role_id : 0,
      role_name: typeof record.role_name === "string" ? record.role_name : "",
      role_permissions: Array.isArray(record.role_permissions)
        ? record.role_permissions.filter((item): item is string => typeof item === "string")
        : [],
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
  if (typeof record.client_secret !== "string") return null;
  return { clientSecret: record.client_secret, account: String(record.name ?? account) };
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
