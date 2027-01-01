"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { AdminTabLayout } from "@/components/admin/AdminTabLayout";
import { BuiltinExamplesCard } from "@/components/BuiltinExamplesCard";
import { ListPager } from "@/components/ListPager";
import { UserPicker } from "@/components/UserPicker";
import { ListSearch } from "@/components/ListSearch";
import {
  Alert,
  App,
  Button,
  Checkbox,
  Input,
  Modal,
  Popconfirm,
  RowActionsMenu,
  Segmented,
  Select,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
} from "@/components/ui/kit";
import type { RowActionItem, TableColumnsType } from "@/components/ui/kit";
import {
  FacetedFilterBar,
  optionCounts,
  type FacetField,
} from "@/components/ui/FacetedFilterBar";
import { PERMISSION_GROUPS, permissionGroup } from "@/lib/adminAccess";
import type { PermissionGroupKey } from "@/lib/adminAccess";
import { apiFetch } from "@/lib/api";
import { formatInMacau } from "@/lib/runDisplay";
import { clampPage, pageSlice } from "@/lib/pagination";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";

const LIST_PAGE_SIZE = 10;

type RoleUsageCounts = { tasks: number; folders: number; service_accounts: number };
type RoleUsageTask = {
  dag_id: number;
  dag_name: string;
  folder_name: string | null;
  subject_type: "user" | "team";
  subject_id: string;
  subject_label: string;
  effect: "allow" | "deny";
};
type RoleUsageFolder = {
  folder_id: number;
  folder_name: string;
  subject_type: "user" | "team";
  subject_id: string;
  subject_label: string;
  effect: "allow" | "deny";
};
type RoleUsageAccount = { id: number; name: string; client_id: string; enabled: boolean };
type RoleUsage = {
  tasks: RoleUsageTask[];
  folders: RoleUsageFolder[];
  service_accounts: RoleUsageAccount[];
};
type RoleRow = {
  id: number;
  name: string;
  permissions: string[];
  is_system: boolean;
  default_permissions?: string[] | null;
  is_customized?: boolean;
  in_use: number;
  usage_counts?: RoleUsageCounts;
};

type TeamMemberRow = { id: number; username: string; is_team_admin: boolean };
type TeamRow = {
  id: number;
  name: string;
  members: TeamMemberRow[];
  can_manage_members: boolean;
  is_team_admin: boolean;
};
type FolderRow = { id: number; name: string; task_count: number };
type UserRow = {
  username: string;
  auth_source: "local" | "ldap";
  is_active: boolean;
  is_global_admin: boolean;
  first_login_at: string | null;
  last_login_at: string | null;
  local_user_id: number | null;
  whitelist_entry_id?: number | null;
  pending_allowlist?: boolean;
};
type AclRow = {
  id?: number;
  subject_type: "user" | "team";
  subject_id: string;
  role_id: number;
  role_name?: string;
  effect: "allow" | "deny";
};
type AclDraft = {
  subject_type: "user" | "team";
  subject_id: string;
  role_id: number;
  effect: "allow" | "deny";
};

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (detail && typeof detail === "object" && "message" in detail) {
      const message = (detail as { message: unknown }).message;
      if (typeof message === "string" && message.length > 0) return message;
    }
  }
  return `Request failed (${status})`;
}

function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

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

function included(value: string, needle: string): boolean {
  return value.toLowerCase().includes(needle);
}

function samePermissions(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((item, index) => item === b[index]);
}

export function UsersPanel() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<UserRow[]>(
    () => getQueryCache<UserRow[]>("admin:users") ?? [],
  );
  const [teams, setTeams] = useState<TeamRow[]>(
    () => getQueryCache<TeamRow[]>("admin:teams") ?? [],
  );
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<"ldap" | "local">("ldap");
  const [addError, setAddError] = useState<string | null>(null);
  const [ldapUsername, setLdapUsername] = useState("");
  const [allowSaving, setAllowSaving] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [accountLevel, setAccountLevel] = useState<"standard" | "admin">("standard");
  const [teamIds, setTeamIds] = useState<number[]>([]);
  const [resetUser, setResetUser] = useState<UserRow | null>(null);
  const [resetValue, setResetValue] = useState("");
  const [resetSaving, setResetSaving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(
    () => getQueryCache<UserRow[]>("admin:users") === undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sources, setSources] = useState<string[]>([]);
  const [admins, setAdmins] = useState<string[]>([]);
  const [enabledStates, setEnabledStates] = useState<string[]>([]);
  const [page, setPage] = useState(1);

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("admin:users") === undefined) setLoading(true);
    try {
      const [response, teamResponse] = await Promise.all([
        apiFetch("/users"),
        apiFetch("/teams"),
      ]);
      const body = await readJson(response);
      const teamBody = await readJson(teamResponse);
      if (!response.ok) {
        invalidateQueryCacheForStatus("admin:users", response.status);
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      setError(null);
      const nextUsers = Array.isArray(body) ? (body as UserRow[]) : [];
      const nextTeams = teamResponse.ok && Array.isArray(teamBody) ? (teamBody as TeamRow[]) : [];
      setQueryCache("admin:users", nextUsers, { epoch });
      setRows(nextUsers);
      if (teamResponse.ok && Array.isArray(teamBody)) {
        setQueryCache("admin:teams", nextTeams, { epoch });
        setTeams(nextTeams);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function clearAddUserError() {
    setAddError(null);
    message.clear("add-user-error");
  }

  function resetAddUserForm() {
    message.clear("add-user-error");
    setAddMode("ldap");
    setAddError(null);
    setLdapUsername("");
    setUsername("");
    setPassword("");
    setAccountLevel("standard");
    setTeamIds([]);
  }

  function openAddUser() {
    resetAddUserForm();
    setAddOpen(true);
  }

  function closeAddUser() {
    if (saving || allowSaving) return;
    setAddOpen(false);
    resetAddUserForm();
  }

  function switchAddMode(next: "ldap" | "local") {
    if (saving || allowSaving) return;
    setAddMode(next);
    clearAddUserError();
  }

  async function create() {
    if (!username.trim() || password.length < 6) {
      const detail = "Username and a password of at least 6 characters are required";
      setAddError(detail);
      message.error({ content: detail, key: "add-user-error" });
      return;
    }
    clearAddUserError();
    setSaving(true);
    try {
      const response = await apiFetch("/local-users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: username.trim(),
          password,
          is_global_admin: accountLevel === "admin",
          team_ids: teamIds,
        }),
      });
      const body = await readJson(response);
      if (!response.ok) {
        const detail = explain(body, response.status);
        setAddError(detail);
        message.error({ content: detail, key: "add-user-error" });
        return;
      }
      message.success("Local user created");
      resetAddUserForm();
      setAddOpen(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function allowLdapUser() {
    const value = ldapUsername.trim();
    if (!value) {
      const detail = "Enter an LDAP username";
      setAddError(detail);
      message.error({ content: detail, key: "add-user-error" });
      return;
    }
    clearAddUserError();
    setAllowSaving(true);
    try {
      const response = await apiFetch("/login-whitelist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: value }),
      });
      if (!response.ok) {
        const detail = explain(await readJson(response), response.status);
        setAddError(detail);
        message.error({ content: detail, key: "add-user-error" });
        return;
      }
      message.success("LDAP user allowed");
      resetAddUserForm();
      setAddOpen(false);
      await load();
    } finally {
      setAllowSaving(false);
    }
  }

  function submitAddUser() {
    if (addMode === "ldap") {
      void allowLdapUser();
      return;
    }
    void create();
  }

  async function removeAllowlist(row: UserRow) {
    if (row.whitelist_entry_id === null || row.whitelist_entry_id === undefined) return;
    const response = await apiFetch(`/login-whitelist/${row.whitelist_entry_id}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    message.success(`${row.username} removed from allowlist`);
    await load();
  }

  async function setEnabled(row: UserRow, enabled: boolean) {
    const response = await apiFetch(`/users/${encodeURIComponent(row.username)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ is_active: enabled }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  async function toggleAdmin(row: UserRow, value: boolean) {
    const response = await apiFetch(`/users/${encodeURIComponent(row.username)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ is_global_admin: value }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    message.success(
      value
        ? `${row.username} promoted to Global Admin`
        : `${row.username} set to Standard user`,
    );
    await load();
  }

  function openResetPassword(row: UserRow) {
    if (row.local_user_id === null) return;
    setResetUser(row);
    setResetValue("");
  }

  async function resetPassword() {
    if (!resetUser || resetUser.local_user_id === null || resetSaving) return;
    if (resetValue.length < 6) {
      message.error("Password must be at least 6 characters");
      return;
    }
    setResetSaving(true);
    try {
      const response = await apiFetch(`/local-users/${resetUser.local_user_id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: resetValue }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      message.success("Password reset");
      setResetUser(null);
      setResetValue("");
    } finally {
      setResetSaving(false);
    }
  }

  async function remove(row: UserRow) {
    if (row.local_user_id === null) return;
    const response = await apiFetch(`/local-users/${row.local_user_id}`, { method: "DELETE" });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  const columns: TableColumnsType<UserRow> = [
    {
      title: "Username",
      key: "username",
      width: 230,
      render: (_value, row) => (
        <Tooltip title={row.username}>
          <span className="block max-w-[220px] truncate font-mono text-xs">
            {row.username}
          </span>
        </Tooltip>
      ),
    },
    {
      title: "Source",
      key: "source",
      width: 90,
      render: (_value, row) => (
        <Tag color={row.auth_source === "ldap" ? "gold" : "blue"}>
          {row.auth_source === "ldap" ? "LDAP" : "Local"}
        </Tag>
      ),
    },
    {
      title: "Admin",
      key: "access",
      width: 120,
      render: (_value, row) => {
        if (row.pending_allowlist) {
          return <span className="text-xs text-fg-muted">—</span>;
        }
        const isBuiltinAdmin =
          row.auth_source === "local" && row.local_user_id === null && row.is_global_admin;
        if (isBuiltinAdmin) {
          return (
            <Tooltip title="Built-in admin (locked)">
              <span>
                <Tag color="gold">Built-in</Tag>
              </span>
            </Tooltip>
          );
        }
        return (
          <Switch
            aria-label={`Global admin for ${row.username}`}
            checked={row.is_global_admin}
            onChange={(checked) => void toggleAdmin(row, checked)}
          />
        );
      },
    },
    {
      title: "First login",
      key: "first_login",
      width: 190,
      render: (_value, row) => (
        <span className="whitespace-nowrap text-xs tabular-nums">
          {row.pending_allowlist ? <Tag color="blue">Pending</Tag> : formatInMacau(row.first_login_at)}
        </span>
      ),
    },
    {
      title: "Last login",
      key: "last_login",
      width: 190,
      render: (_value, row) => (
        <span className="whitespace-nowrap text-xs tabular-nums">
          {formatInMacau(row.last_login_at)}
        </span>
      ),
    },
    {
      title: "Enabled",
      key: "enabled",
      width: 96,
      render: (_value, row) =>
        row.pending_allowlist ? (
          <span className="text-xs text-fg-muted">—</span>
        ) : (
          <Switch
            aria-label={`Enabled for ${row.username}`}
            checked={row.is_active}
            onChange={(checked) => void setEnabled(row, checked)}
          />
        ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 72,
      align: "right",
      className: "px-3",
      render: (_value, row) => {
        const items: RowActionItem[] = [];
        if (row.local_user_id !== null) {
          items.push(
            {
              key: "reset-password",
              label: "Reset password",
              onSelect: () => openResetPassword(row),
            },
            {
              key: "delete",
              label: "Delete",
              danger: true,
              confirm: {
                title: `Delete ${row.username}?`,
                okText: "Delete",
                cancelText: "Cancel",
              },
              onSelect: () => remove(row),
            },
          );
        }
        if (row.whitelist_entry_id !== null && row.whitelist_entry_id !== undefined) {
          items.push({
            key: "remove-allowlist",
            label: "Remove from allowlist",
            danger: true,
            confirm: {
              title: `Remove ${row.username} from the allowlist?`,
              description: `${row.username} will not be able to sign in again. An open session stays valid until logout.`,
              okText: "Remove",
              cancelText: "Cancel",
            },
            onSelect: () => removeAllowlist(row),
          });
        }
        if (items.length === 0) return null;
        return <RowActionsMenu label={`Actions for ${row.username}`} items={items} />;
      },
    },
  ];

  const sourceValue = (row: UserRow) => (row.auth_source === "ldap" ? "ldap" : "local");
  const adminValue = (row: UserRow) => (row.is_global_admin ? "admin" : "standard");
  const enabledValue = (row: UserRow) => (row.is_active ? "enabled" : "disabled");

  const sourceCounts = useMemo(() => optionCounts(rows, sourceValue), [rows]);
  const adminCounts = useMemo(() => optionCounts(rows, adminValue), [rows]);
  const enabledCounts = useMemo(() => optionCounts(rows, enabledValue), [rows]);

  const filtersActive =
    Boolean(query.trim()) || sources.length > 0 || admins.length > 0 || enabledStates.length > 0;

  function resetFilters() {
    setQuery("");
    setSources([]);
    setAdmins([]);
    setEnabledStates([]);
    setPage(1);
  }

  const fields: FacetField[] = [
    {
      key: "source",
      label: "Source",
      ariaLabel: "Source filter",
      options: [
        { value: "local", label: "Local", count: sourceCounts.get("local") ?? 0 },
        { value: "ldap", label: "LDAP", count: sourceCounts.get("ldap") ?? 0 },
      ],
      selected: sources,
      onChange: (next) => {
        setSources(next);
        setPage(1);
      },
    },
    {
      key: "admin",
      label: "Admin",
      ariaLabel: "Admin filter",
      options: [
        { value: "admin", label: "Admin", count: adminCounts.get("admin") ?? 0 },
        { value: "standard", label: "Standard", count: adminCounts.get("standard") ?? 0 },
      ],
      selected: admins,
      onChange: (next) => {
        setAdmins(next);
        setPage(1);
      },
    },
    {
      key: "enabled",
      label: "Enabled",
      ariaLabel: "Enabled filter",
      options: [
        { value: "enabled", label: "Enabled", count: enabledCounts.get("enabled") ?? 0 },
        { value: "disabled", label: "Disabled", count: enabledCounts.get("disabled") ?? 0 },
      ],
      selected: enabledStates,
      onChange: (next) => {
        setEnabledStates(next);
        setPage(1);
      },
    },
  ];

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (needle && !included(row.username, needle)) return false;
      if (sources.length > 0 && !sources.includes(sourceValue(row))) return false;
      if (admins.length > 0 && !admins.includes(adminValue(row))) return false;
      if (enabledStates.length > 0 && !enabledStates.includes(enabledValue(row))) return false;
      return true;
    });
  }, [admins, enabledStates, query, rows, sources]);
  const safePage = clampPage(page, filtered.length, LIST_PAGE_SIZE);
  const visible = pageSlice(filtered, safePage, LIST_PAGE_SIZE);

  return (
    <AdminTabLayout
      title="Users directory"
      description="Local accounts, LDAP identities, and pending LDAP allowlist entries. Login timestamps are shown in Macau time."
      actions={
        <Button type="primary" onClick={openAddUser}>
          + Add user
        </Button>
      }
    >
      {error ? (
        <div className="px-4 pt-4">
          <Alert type="error" showIcon title={error} />
        </div>
      ) : null}
      <FacetedFilterBar
        embedded
        testId="users-filter-bar"
        fields={fields}
        search={{
          value: query,
          onChange: (value) => {
            setQuery(value);
            setPage(1);
          },
          label: "Search users",
          placeholder: "Search users",
          minWidthClass: "min-w-[14rem]",
          maxWidthClass: "sm:max-w-[20rem]",
        }}
        shown={filtered.length}
        total={rows.length}
        onReset={resetFilters}
        resetDisabled={!filtersActive}
      />
      <div className="overflow-hidden">
        <Table<UserRow>
          rowKey="username"
          size="middle"
          columns={columns}
          dataSource={visible}
          pagination={false}
          locale={{
            emptyText: filtersActive ? (
              <div className="flex flex-col items-center gap-2">
                <span>No users match these filters</span>
                <Button size="small" onClick={resetFilters}>
                  Clear filters
                </Button>
              </div>
            ) : (
              "No users yet"
            ),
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
        title="Add user"
        open={addOpen}
        okText={addMode === "ldap" ? "Allow user" : "Create user"}
        cancelText="Cancel"
        confirmLoading={saving || allowSaving}
        onCancel={closeAddUser}
        onOk={submitAddUser}
        destroyOnHidden
      >
        <div className="flex flex-col gap-4">
          <Segmented<"ldap" | "local">
            aria-label="User type"
            value={addMode}
            onChange={switchAddMode}
            options={[
              { label: "LDAP user", value: "ldap" },
              { label: "Local user", value: "local" },
            ]}
            disabled={saving || allowSaving}
            className="flex w-full [&>button]:flex-1"
          />
          {addError ? (
            <div data-testid="add-user-error">
              <Alert type="error" showIcon title={addError} />
            </div>
          ) : null}
          {addMode === "ldap" ? (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void allowLdapUser();
              }}
            >
              <p className="m-0 text-sm leading-5 text-fg-muted">
                Allow an LDAP identity to sign in. The account is created on first login.
              </p>
              <label className="flex flex-col gap-1.5 text-xs text-fg-secondary">
                LDAP username
                <Input
                  aria-label="LDAP username"
                  placeholder="LDAP username"
                  maxLength={255}
                  autoFocus
                  value={ldapUsername}
                  onChange={(event) => {
                    setLdapUsername(event.target.value);
                    clearAddUserError();
                  }}
                />
              </label>
            </form>
          ) : (
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void create();
              }}
            >
              <label className="flex flex-col gap-1.5 text-xs text-fg-secondary">
                Username
                <Input
                  aria-label="Local username"
                  placeholder="Username"
                  value={username}
                  autoFocus
                  onChange={(event) => {
                    setUsername(event.target.value);
                    clearAddUserError();
                  }}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs text-fg-secondary">
                Password
                <Input
                  aria-label="Local password"
                  placeholder="At least 6 characters"
                  type="password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    clearAddUserError();
                  }}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs text-fg-secondary">
                Account level
                <Select<"standard" | "admin">
                  aria-label="Account level"
                  value={accountLevel}
                  options={[
                    { value: "standard", label: "Standard user" },
                    { value: "admin", label: "Global Admin" },
                  ]}
                  onChange={(value) => setAccountLevel(value ?? "standard")}
                  style={{ width: "100%" }}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs text-fg-secondary">
                Teams
                <Select<number>
                  aria-label="Teams"
                  loading={loading}
                  mode="multiple"
                  showSearch
                  placeholder="Select teams"
                  value={teamIds}
                  options={teams.map((team) => ({ value: team.id, label: team.name }))}
                  onChange={(value) => setTeamIds(Array.isArray(value) ? value : [])}
                  style={{ width: "100%" }}
                />
              </label>
            </form>
          )}
        </div>
      </Modal>
      <Modal
        title={resetUser ? `Reset password for ${resetUser.username}` : "Reset password"}
        open={resetUser !== null}
        okText="Reset password"
        cancelText="Cancel"
        confirmLoading={resetSaving}
        onCancel={() => {
          if (!resetSaving) setResetUser(null);
        }}
        onOk={() => void resetPassword()}
        destroyOnHidden
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void resetPassword();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            New password
            <Input
              aria-label="New password"
              type="password"
              autoFocus
              placeholder="At least 6 characters"
              value={resetValue}
              onChange={(event) => setResetValue(event.target.value)}
            />
          </label>
        </form>
      </Modal>
    </AdminTabLayout>
  );
}

export function TeamsPanel({
  canCreate,
  adminLayout = false,
}: {
  canCreate: boolean;
  adminLayout?: boolean;
}) {
  const { message } = App.useApp();
  const [teams, setTeams] = useState<TeamRow[]>(
    () => getQueryCache<TeamRow[]>("admin:teams") ?? [],
  );
  const [name, setName] = useState("");
  const [memberDrafts, setMemberDrafts] = useState<Record<number, string>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [renameTeam, setRenameTeam] = useState<TeamRow | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [managingTeamId, setManagingTeamId] = useState<number | null>(null);
  const managingTeam = useMemo(
    () => (managingTeamId === null ? null : (teams.find((team) => team.id === managingTeamId) ?? null)),
    [managingTeamId, teams],
  );

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    const response = await apiFetch("/teams");
    const body = await readJson(response);
    if (!response.ok) {
      invalidateQueryCacheForStatus("admin:teams", response.status);
      setTeams([]);
      setError(explain(body, response.status));
      return;
    }
    setError(null);
    const next = Array.isArray(body) ? (body as TeamRow[]) : [];
    setQueryCache("admin:teams", next, { epoch });
    setTeams(next);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function openCreateTeam() {
    setName("");
    setCreateOpen(true);
  }

  async function createTeam() {
    const next = name.trim();
    if (!next || saving) return;
    setSaving(true);
    try {
      const response = await apiFetch("/teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: next }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      message.success("Team created");
      setName("");
      setCreateOpen(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  function openRename(row: TeamRow) {
    setRenameTeam(row);
    setRenameName(row.name);
  }

  async function rename() {
    if (!renameTeam || renameSaving) return;
    const next = renameName.trim();
    if (!next || next === renameTeam.name) {
      setRenameTeam(null);
      return;
    }
    setRenameSaving(true);
    try {
      const response = await apiFetch(`/teams/${renameTeam.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: next }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      setRenameTeam(null);
      await load();
    } finally {
      setRenameSaving(false);
    }
  }

  async function remove(row: TeamRow) {
    const response = await apiFetch(`/teams/${row.id}`, { method: "DELETE" });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  async function addMember(row: TeamRow) {
    const username = (memberDrafts[row.id] ?? "").trim();
    if (!username) return;
    const response = await apiFetch(`/teams/${row.id}/members`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    setMemberDrafts((current) => ({ ...current, [row.id]: "" }));
    await load();
  }

  async function removeMember(row: TeamRow, member: TeamMemberRow) {
    const response = await apiFetch(`/teams/${row.id}/members/${member.id}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  async function setTeamAdmin(row: TeamRow, member: TeamMemberRow, value: boolean) {
    const response = await apiFetch(`/teams/${row.id}/members/${member.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ is_team_admin: value }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  const columns: TableColumnsType<TeamRow> = [
    {
      title: "Team",
      key: "team",
      render: (_value, row) => {
        const adminCount = row.members.filter((member) => member.is_team_admin).length;
        return (
          <div>
            <div className="font-medium">{row.name}</div>
            <div className="text-xs text-fg-muted">
              {row.members.length} member{row.members.length === 1 ? "" : "s"}
              {adminCount > 0 ? ` · ${adminCount} admin${adminCount === 1 ? "" : "s"}` : ""}
              {row.is_team_admin ? " · you are a team admin" : ""}
            </div>
          </div>
        );
      },
    },
    {
      title: "Members",
      key: "members",
      render: (_value, row) => {
        const preview = row.members.slice(0, 3);
        const remaining = row.members.length - preview.length;
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            {row.members.length === 0 ? (
              <span className="text-xs text-fg-muted">No members</span>
            ) : (
              <>
                {preview.map((member) => (
                  <Tag
                    key={member.id}
                    color={member.is_team_admin ? "blue" : "default"}
                    className="font-mono text-xs"
                    title={member.is_team_admin ? `${member.username} (Team admin)` : member.username}
                  >
                    {member.username}
                  </Tag>
                ))}
                {remaining > 0 ? (
                  <Tag className="tabular-nums text-xs">+{remaining} more</Tag>
                ) : null}
              </>
            )}
          </div>
        );
      },
    },
    {
      title: "Actions",
      key: "actions",
      width: 72,
      align: "right",
      className: "px-3",
      render: (_value, row) => {
        const items: RowActionItem[] = [];
        if (row.can_manage_members || row.members.length > 0) {
          items.push({
            key: "manage-members",
            label: "Manage members",
            onSelect: () => setManagingTeamId(row.id),
          });
        }
        if (canCreate) {
          items.push(
            { key: "rename", label: "Rename", onSelect: () => openRename(row) },
            {
              key: "delete",
              label: "Delete",
              danger: true,
              confirm: {
                title: `Delete ${row.name}?`,
                okText: "Delete",
                cancelText: "Cancel",
              },
              onSelect: () => remove(row),
            },
          );
        }
        return <RowActionsMenu label={`Actions for ${row.name}`} items={items} />;
      },
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    teams,
    query,
    (row, needle) =>
      included(row.name, needle) ||
      row.members.some((member) => included(member.username, needle)),
  );

  const createButton = canCreate ? (
    <Button type="primary" onClick={openCreateTeam}>
      + Create team
    </Button>
  ) : null;

  const content = (
    <>
      {error ? (
        <div className={adminLayout ? "px-4 pt-4" : "mb-3"}>
          <Alert type="error" showIcon title={error} />
        </div>
      ) : null}
      <div
        className={
          adminLayout
            ? "flex flex-wrap items-center gap-2 border-b border-border px-4 py-3"
            : "mb-3 flex flex-wrap items-center gap-2"
        }
      >
        <ListSearch label="Search teams" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {teams.length}
        </span>
        {!adminLayout && canCreate ? <span className="ml-auto">{createButton}</span> : null}
      </div>
      <div className="overflow-hidden">
        <Table<TeamRow>
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={visible}
          pagination={false}
          locale={{
            emptyText: query.trim()
              ? "No teams match this search"
              : canCreate
                ? "No teams yet"
                : "You are not a member of any team",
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
        title="Create team"
        open={createOpen}
        okText="Create team"
        cancelText="Cancel"
        confirmLoading={saving}
        onCancel={() => {
          if (saving) return;
          setCreateOpen(false);
          setName("");
        }}
        onOk={() => void createTeam()}
        destroyOnHidden
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createTeam();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            Team name
            <Input
              aria-label="Team name"
              autoFocus
              maxLength={255}
              placeholder="Team name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        </form>
      </Modal>
      <Modal
        title={managingTeam ? `Manage members · ${managingTeam.name}` : "Manage members"}
        open={managingTeam !== null}
        width={620}
        onCancel={() => setManagingTeamId(null)}
        footer={
          <Button onClick={() => setManagingTeamId(null)}>
            Done
          </Button>
        }
        destroyOnHidden
      >
        {managingTeam ? (
          <div className="flex flex-col gap-3">
            {managingTeam.can_manage_members ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void addMember(managingTeam);
                }}
              >
                <div className="min-w-[200px] flex-1">
                  <UserPicker
                    label={`Add member to ${managingTeam.name}`}
                    placeholder="Username (LDAP allowed)"
                    value={memberDrafts[managingTeam.id] ?? ""}
                    onChange={(value) =>
                      setMemberDrafts((current) => ({ ...current, [managingTeam.id]: value }))
                    }
                    className="w-full"
                  />
                </div>
                <Button type="primary" htmlType="submit">
                  Add
                </Button>
              </form>
            ) : null}
            {managingTeam.members.length === 0 ? (
              <div className="rounded-lg border border-border px-3 py-6 text-center text-xs text-fg-muted">
                No members yet
              </div>
            ) : (
              <div className="max-h-[50vh] divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {managingTeam.members.map((member) => (
                  <div
                    key={member.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-mono text-sm text-foreground">
                        {member.username}
                      </span>
                      {!canCreate && member.is_team_admin ? (
                        <Tag color="blue">Team admin</Tag>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      {canCreate ? (
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                          <span
                            className={
                              member.is_team_admin
                                ? "font-medium text-blue-700 dark:text-blue-300"
                                : "text-fg-muted"
                            }
                          >
                            Team admin
                          </span>
                          <Switch
                            size="small"
                            aria-label={`Team admin for ${member.username}`}
                            checked={member.is_team_admin}
                            onChange={(checked) => void setTeamAdmin(managingTeam, member, checked)}
                          />
                        </label>
                      ) : null}
                      {managingTeam.can_manage_members && (canCreate || !member.is_team_admin) ? (
                        <Popconfirm
                          title={`Remove ${member.username}?`}
                          okText="Remove"
                          cancelText="Cancel"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => removeMember(managingTeam, member)}
                        >
                          <Button type="link" danger size="small" className="px-0">
                            Remove
                          </Button>
                        </Popconfirm>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </Modal>
      <Modal
        title="Rename team"
        open={renameTeam !== null}
        okText="Save name"
        cancelText="Cancel"
        confirmLoading={renameSaving}
        onCancel={() => {
          if (!renameSaving) setRenameTeam(null);
        }}
        onOk={() => void rename()}
        destroyOnHidden
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <Input
            aria-label="Team name"
            autoFocus
            maxLength={255}
            value={renameName}
            onChange={(event) => setRenameName(event.target.value)}
          />
        </form>
      </Modal>
    </>
  );

  if (adminLayout) {
    return (
      <AdminTabLayout
        title="Teams"
        description="Organize users into teams for shared access and administration."
        actions={createButton}
      >
        {content}
      </AdminTabLayout>
    );
  }

  return <div className="p-4">{content}</div>;
}

export function RolesPanel({ canManage }: { canManage: boolean }) {
  const { message } = App.useApp();
  const [roles, setRoles] = useState<RoleRow[]>(
    () => getQueryCache<RoleRow[]>("admin:roles") ?? [],
  );
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>(["task.view"]);
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [permissionTab, setPermissionTab] = useState<PermissionGroupKey>("tasks");
  const [createPermissionTab, setCreatePermissionTab] = useState<PermissionGroupKey>("tasks");
  const [actionError, setActionError] = useState<string | null>(null);
  const [usageRole, setUsageRole] = useState<RoleRow | null>(null);
  const [usage, setUsage] = useState<RoleUsage | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageQuery, setUsageQuery] = useState("");
  const [savedRoles, setSavedRoles] = useState<Record<number, string[]>>(() => {
    const cached = getQueryCache<RoleRow[]>("admin:roles");
    return cached
      ? Object.fromEntries(cached.map((row) => [row.id, [...row.permissions].sort()]))
      : {};
  });

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    const response = await apiFetch("/roles");
    const body = await readJson(response);
    if (!response.ok) {
      invalidateQueryCacheForStatus("admin:roles", response.status);
      setError(explain(body, response.status));
      return;
    }
    setError(null);
    const rows = Array.isArray(body) ? (body as RoleRow[]) : [];
    setActionError(null);
    setQueryCache("admin:roles", rows, { epoch });
    setRoles(rows);
    setSavedRoles(
      Object.fromEntries(rows.map((row) => [row.id, [...row.permissions].sort()])),
    );
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function openCreateRole() {
    setName("");
    setPicked(["task.view"]);
    setCreatePermissionTab("tasks");
    setCreateOpen(true);
  }

  async function create() {
    const next = name.trim();
    if (!next || saving) return;
    setSaving(true);
    try {
      const response = await apiFetch("/roles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: next, permissions: picked }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      message.success("Role created");
      setName("");
      setPicked(["task.view"]);
      setCreateOpen(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function savePermissions(row: RoleRow, permissions: string[]) {
    const response = await apiFetch(`/roles/${row.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    message.success("Role updated");
    await load();
  }

  async function resetRole(row: RoleRow) {
    const response = await apiFetch(`/roles/${row.id}/reset`, { method: "POST" });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    message.success(`${row.name} reset to defaults`);
    await load();
  }

  async function remove(row: RoleRow) {
    const response = await apiFetch(`/roles/${row.id}`, { method: "DELETE" });
    if (!response.ok) {
      const detail = explain(await readJson(response), response.status);
      setActionError(detail);
      message.error(detail);
      return;
    }
    setActionError(null);
    await load();
  }

  async function openUsage(row: RoleRow) {
    setUsageRole(row);
    setUsage(null);
    setUsageError(null);
    setUsageQuery("");
    setUsageLoading(true);
    try {
      const response = await apiFetch(`/roles/${row.id}/usage`);
      const body = await readJson(response);
      if (!response.ok) {
        setUsageError(explain(body, response.status));
        return;
      }
      const record = (body ?? {}) as Partial<RoleUsage>;
      setUsage({
        tasks: Array.isArray(record.tasks) ? record.tasks : [],
        folders: Array.isArray(record.folders) ? record.folders : [],
        service_accounts: Array.isArray(record.service_accounts) ? record.service_accounts : [],
      });
    } catch (cause: unknown) {
      setUsageError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setUsageLoading(false);
    }
  }

  const columns: TableColumnsType<RoleRow> = [
    {
      title: "Role",
      key: "role",
      width: 210,
      render: (_value, row) => (
        <div className="flex flex-wrap items-center gap-1.5 font-medium">
          <span>{row.name}</span>
          {row.is_system ? <Tag color="gold">System</Tag> : null}
          {row.is_system && row.is_customized ? (
            <Tag color="blue">Customized</Tag>
          ) : null}
        </div>
      ),
    },
    {
      title: "In use",
      key: "in_use",
      width: 96,
      render: (_value, row) => (
        <Button
          type="link"
          size="small"
          className="px-0 tabular-nums"
          data-testid={`role-in-use-${row.name}`}
          aria-label={`View usage for ${row.name}`}
          onClick={() => void openUsage(row)}
        >
          {row.in_use}
        </Button>
      ),
    },
    {
      title: "Permissions",
      key: "permissions",
      render: (_value, row) => (
        <div className="flex flex-col gap-1.5">
          {permissionGroup(permissionTab).permissions.map(([key, label, description]) => (
            <Checkbox
              key={key}
              title={description}
              checked={row.permissions.includes(key)}
              disabled={!canManage}
              onChange={(event) => {
                const next = event.target.checked
                  ? Array.from(new Set([...row.permissions, key]))
                  : row.permissions.filter((item) => item !== key);
                setRoles((current) =>
                  current.map((item) =>
                    item.id === row.id ? { ...item, permissions: next } : item,
                  ),
                );
              }}
            >
              <span className="text-xs" title={description}>{label}</span>
            </Checkbox>
          ))}
        </div>
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 72,
      align: "right",
      className: "px-3",
      render: (_value, row) => {
        const items: RowActionItem[] = [];
        if (canManage) {
          items.push({
            key: "save",
            label: "Save",
            testId: `role-save-${row.name}`,
            disabled: samePermissions(row.permissions, savedRoles[row.id] ?? []),
            onSelect: () => savePermissions(row, row.permissions),
          });
        }
        items.push({
          key: "usage",
          label: "View usage",
          testId: `role-view-usage-${row.name}`,
          onSelect: () => openUsage(row),
        });
        if (canManage && row.is_system && row.is_customized) {
          items.push({
            key: "reset",
            label: "Reset",
            testId: `role-reset-${row.name}`,
            danger: true,
            confirm: {
              title: `Reset ${row.name} to default permissions?`,
              description: "All ACL holders will immediately revert to the default permissions.",
              okText: "Reset",
              cancelText: "Cancel",
            },
            onSelect: () => resetRole(row),
          });
        }
        if (canManage && !row.is_system) {
          items.push({
            key: "delete",
            label: "Delete",
            danger: true,
            confirm: {
              title: `Delete ${row.name}?`,
              okText: "Delete",
              cancelText: "Cancel",
            },
            onSelect: () => remove(row),
          });
        }
        return <RowActionsMenu label={`Actions for ${row.name}`} items={items} />;
      },
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    roles,
    query,
    (row, needle) => included(row.name, needle),
  );

  const usageNeedle = usageQuery.trim().toLowerCase();
  const matchesUsage = (...values: Array<string | null | undefined>) =>
    usageNeedle === ""
      ? true
      : values.some((value) => (value ?? "").toLowerCase().includes(usageNeedle));
  const usageTasks = usage
    ? usage.tasks.filter((task) =>
        matchesUsage(
          task.dag_name,
          task.folder_name,
          task.subject_label,
          task.subject_id,
          task.subject_type,
          task.effect,
        ),
      )
    : [];
  const usageFolders = usage
    ? usage.folders.filter((folder) =>
        matchesUsage(
          folder.folder_name,
          folder.subject_label,
          folder.subject_id,
          folder.subject_type,
          folder.effect,
        ),
      )
    : [];
  const usageAccounts = usage
    ? usage.service_accounts.filter((account) =>
        matchesUsage(account.name, account.client_id, account.enabled ? "enabled" : "disabled"),
      )
    : [];

  return (
    <AdminTabLayout
      title="System and custom roles"
      description="Four built-in system roles (Viewer, Runner, Operator, and Editor) plus any custom roles you add. System roles can be customized or reset to defaults; custom roles can be deleted."
      actions={
        canManage ? (
          <Button type="primary" onClick={openCreateRole}>
            + Create role
          </Button>
        ) : undefined
      }
    >
      {error ? (
        <div className="px-4 pt-4">
          <Alert type="error" showIcon title={error} />
        </div>
      ) : null}
      {actionError ? (
        <div data-testid="role-action-error" className="px-4 pt-4">
          <Alert type="error" showIcon title={actionError} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <ListSearch label="Search roles" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {roles.length}
        </span>
      </div>
      <div className="p-4">
        <Tabs
          activeKey={permissionTab}
          onChange={(key) => setPermissionTab(key as PermissionGroupKey)}
          className="mb-3"
          items={PERMISSION_GROUPS.map((group) => ({
            key: group.key,
            label: (
              <span>
                {group.label}
                <span aria-hidden="true" className="ml-1 text-xs text-fg-muted">
                  ({group.permissions.length})
                </span>
              </span>
            ),
          }))}
        />
        <div className="overflow-x-auto">
          <Table<RoleRow>
            rowKey="id"
            size="middle"
            columns={columns}
            dataSource={visible}
            pagination={false}
            locale={{ emptyText: query.trim() ? "No roles match this search" : undefined }}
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
      <Modal
        title="Create role"
        open={createOpen}
        okText="Create role"
        cancelText="Cancel"
        confirmLoading={saving}
        onCancel={() => {
          if (saving) return;
          setCreateOpen(false);
          setName("");
          setPicked(["task.view"]);
        }}
        onOk={() => void create()}
        destroyOnHidden
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            Role name
            <Input
              aria-label="Custom role name"
              autoFocus
              maxLength={255}
              placeholder="Custom role name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-xs text-fg-secondary">Permissions</legend>
            <Tabs
              activeKey={createPermissionTab}
              onChange={(key) => setCreatePermissionTab(key as PermissionGroupKey)}
              items={PERMISSION_GROUPS.map((group) => ({
                key: group.key,
                label: (
                  <span>
                    {group.label}
                    <span aria-hidden="true" className="ml-1 text-xs text-fg-muted">
                      ({group.permissions.length})
                    </span>
                  </span>
                ),
                children: (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-surface-2/40 p-2.5">
                    {group.permissions.map(([key, label, description]) => (
                      <Checkbox
                        key={key}
                        title={description}
                        checked={picked.includes(key)}
                        onChange={(event) =>
                          setPicked((current) =>
                            event.target.checked
                              ? Array.from(new Set([...current, key]))
                              : current.filter((item) => item !== key),
                          )
                        }
                      >
                        <span className="text-xs" title={description}>{label}</span>
                      </Checkbox>
                    ))}
                  </div>
                ),
              }))}
            />
          </fieldset>
        </form>
      </Modal>
      <Modal
        title={usageRole ? `Role usage · ${usageRole.name}` : "Role usage"}
        open={usageRole !== null}
        width={880}
        onCancel={() => setUsageRole(null)}
        footer={<Button onClick={() => setUsageRole(null)}>Close</Button>}
        destroyOnHidden
      >
        <div className="flex flex-col gap-4">
          <Input
            aria-label="Search role usage"
            placeholder="Search tasks, folders, or API clients"
            value={usageQuery}
            onChange={(event) => setUsageQuery(event.target.value)}
          />
          {usageLoading && usage === null ? (
            <div className="py-8 text-center text-xs text-fg-muted" role="status">
              Loading role usage…
            </div>
          ) : null}
          {usageError ? <Alert type="error" showIcon title={usageError} /> : null}
          {usage ? (
            <div className="flex max-h-[60vh] flex-col gap-5 overflow-y-auto pr-1">
              <section className="flex flex-col gap-2" data-testid="role-usage-tasks">
                <div className="flex items-center gap-2">
                  <h3 className="m-0 text-sm font-semibold">Tasks</h3>
                  <Tag>{usageTasks.length}{usageNeedle ? ` of ${usage.tasks.length}` : ""}</Tag>
                </div>
                {usageTasks.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-fg-muted">
                    {usage.tasks.length === 0 ? "No tasks are using this role." : "No tasks match this search."}
                  </div>
                ) : (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {usageTasks.map((task) => (
                      <div
                        key={`${task.dag_id}-${task.subject_type}-${task.subject_id}-${task.effect}-${task.dag_name}`}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground">{task.dag_name}</div>
                          <div className="text-fg-muted">
                            {task.folder_name ? `Folder: ${task.folder_name}` : "No folder"}
                          </div>
                        </div>
                        <Tag color={task.subject_type === "team" ? "blue" : "default"}>
                          {task.subject_type === "team" ? "Team" : "User"}: {task.subject_label}
                        </Tag>
                        <Tag color={task.effect === "deny" ? "red" : "green"}>
                          {task.effect === "deny" ? "Deny" : "Allow"}
                        </Tag>
                      </div>
                    ))}
                  </div>
                )}
              </section>
              <section className="flex flex-col gap-2" data-testid="role-usage-folders">
                <div className="flex items-center gap-2">
                  <h3 className="m-0 text-sm font-semibold">Folders</h3>
                  <Tag>{usageFolders.length}{usageNeedle ? ` of ${usage.folders.length}` : ""}</Tag>
                </div>
                {usageFolders.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-fg-muted">
                    {usage.folders.length === 0 ? "No folders are using this role." : "No folders match this search."}
                  </div>
                ) : (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {usageFolders.map((folder) => (
                      <div
                        key={`${folder.folder_id}-${folder.subject_type}-${folder.subject_id}-${folder.effect}-${folder.folder_name}`}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1 truncate font-medium text-foreground">
                          {folder.folder_name}
                        </div>
                        <Tag color={folder.subject_type === "team" ? "blue" : "default"}>
                          {folder.subject_type === "team" ? "Team" : "User"}: {folder.subject_label}
                        </Tag>
                        <Tag color={folder.effect === "deny" ? "red" : "green"}>
                          {folder.effect === "deny" ? "Deny" : "Allow"}
                        </Tag>
                      </div>
                    ))}
                  </div>
                )}
              </section>
              <section className="flex flex-col gap-2" data-testid="role-usage-api-clients">
                <div className="flex items-center gap-2">
                  <h3 className="m-0 text-sm font-semibold">API Clients</h3>
                  <Tag>{usageAccounts.length}{usageNeedle ? ` of ${usage.service_accounts.length}` : ""}</Tag>
                </div>
                {usageAccounts.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-fg-muted">
                    {usage.service_accounts.length === 0
                      ? "No API clients are using this role."
                      : "No API clients match this search."}
                  </div>
                ) : (
                  <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {usageAccounts.map((account) => (
                      <div
                        key={account.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-foreground">{account.name}</div>
                          <div className="truncate font-mono text-fg-muted">{account.client_id}</div>
                        </div>
                        <Tag color={account.enabled ? "green" : "default"}>
                          {account.enabled ? "Enabled" : "Disabled"}
                        </Tag>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          ) : null}
        </div>
      </Modal>
    </AdminTabLayout>
  );
}

export function FoldersPanel({ canManage }: { canManage: boolean }) {
  const { message } = App.useApp();
  const [folders, setFolders] = useState<FolderRow[]>(
    () => getQueryCache<FolderRow[]>("folders:list") ?? [],
  );
  const [roles, setRoles] = useState<RoleRow[]>(
    () => getQueryCache<RoleRow[]>("admin:roles") ?? [],
  );
  const [teams, setTeams] = useState<TeamRow[]>(
    () => getQueryCache<TeamRow[]>("admin:teams") ?? [],
  );
  const [users, setUsers] = useState<UserRow[]>(() =>
    (getQueryCache<UserRow[]>("admin:users") ?? []).filter((row) => row && row.is_active === true),
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<FolderRow[]>("folders:list") === undefined,
  );
  const [name, setName] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [renameFolder, setRenameFolder] = useState<FolderRow | null>(null);
  const [renameFolderName, setRenameFolderName] = useState("");
  const [renameFolderSaving, setRenameFolderSaving] = useState(false);
  const [acls, setAcls] = useState<AclRow[]>([]);
  const [aclFolder, setAclFolder] = useState<FolderRow | null>(null);
  const [draft, setDraft] = useState<AclDraft>({
    subject_type: "user",
    subject_id: "",
    role_id: 1,
    effect: "allow",
  });
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("folders:list") === undefined) setLoading(true);
    try {
      const [folderResponse, roleResponse, teamResponse, userResponse] = await Promise.all([
        apiFetch("/folders"),
        apiFetch("/roles"),
        apiFetch("/teams"),
        apiFetch("/users"),
      ]);
      const folderBody = await readJson(folderResponse);
      const roleBody = await readJson(roleResponse);
      const teamBody = await readJson(teamResponse);
      const userBody = await readJson(userResponse);
      if (!folderResponse.ok) {
        invalidateQueryCacheForStatus("folders:list", folderResponse.status);
        setError(explain(folderBody, folderResponse.status));
        return;
      }
      setError(null);
      const nextFolders = Array.isArray(folderBody) ? (folderBody as FolderRow[]) : [];
      setQueryCache("folders:list", nextFolders, { epoch });
      setFolders(nextFolders);
      const roleRows = roleResponse.ok && Array.isArray(roleBody) ? (roleBody as RoleRow[]) : [];
      if (roleResponse.ok && Array.isArray(roleBody)) {
        setQueryCache("admin:roles", roleRows, { epoch });
        setRoles(roleRows);
      }
      if (teamResponse.ok && Array.isArray(teamBody)) {
        setQueryCache("admin:teams", teamBody, { epoch });
        setTeams(teamBody as TeamRow[]);
      }
      if (userResponse.ok && Array.isArray(userBody)) {
        setQueryCache("admin:users", userBody, { epoch });
        setUsers((userBody as UserRow[]).filter((row) => row && row.is_active === true));
      }
      setDraft((current) => ({
        ...current,
        role_id: roleRows.some((row) => row.id === current.role_id)
          ? current.role_id
          : (roleRows[0]?.id ?? 1),
      }));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function openCreateFolder() {
    setName("");
    setCreateOpen(true);
  }

  async function create() {
    const next = name.trim();
    if (!next || saving) return;
    setSaving(true);
    try {
      const response = await apiFetch("/folders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: next }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      message.success("Folder created");
      setName("");
      setCreateOpen(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  function openRenameFolder(row: FolderRow) {
    setRenameFolder(row);
    setRenameFolderName(row.name);
  }

  async function rename() {
    if (!renameFolder || renameFolderSaving) return;
    const next = renameFolderName.trim();
    if (!next || next === renameFolder.name) {
      setRenameFolder(null);
      return;
    }
    setRenameFolderSaving(true);
    try {
      const response = await apiFetch(`/folders/${renameFolder.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: next }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      setRenameFolder(null);
      await load();
    } finally {
      setRenameFolderSaving(false);
    }
  }

  async function remove(row: FolderRow) {
    const response = await apiFetch(`/folders/${row.id}`, { method: "DELETE" });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  async function openAcls(row: FolderRow) {
    const response = await apiFetch(`/folders/${row.id}/acls`);
    const body = await readJson(response);
    if (!response.ok) {
      message.error(explain(body, response.status));
      return;
    }
    const entries = body && typeof body === "object" && "entries" in body ? (body as { entries: AclRow[] }).entries : [];
    setAcls(entries);
    setAclFolder(row);
  }

  async function saveAcls() {
    if (!aclFolder) return;
    const response = await apiFetch(`/folders/${aclFolder.id}/acls`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entries: acls }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    message.success("Folder access saved");
    setAclFolder(null);
    await load();
  }

  function addDraft() {
    if (!draft.subject_id.trim()) {
      message.error("Subject is required");
      return;
    }
    setAcls((current) => [
      ...current,
      {
        subject_type: draft.subject_type,
        subject_id: draft.subject_id.trim(),
        role_id: draft.role_id,
        effect: draft.effect,
      },
    ]);
    setDraft((current) => ({ ...current, subject_id: "" }));
  }

  const columns: TableColumnsType<FolderRow> = [
    { title: "Folder", dataIndex: "name" },
    {
      title: "Tasks",
      dataIndex: "task_count",
      width: 100,
      render: (value) => <span className="tabular-nums">{String(value)}</span>,
    },
    {
      title: "Actions",
      key: "actions",
      width: 72,
      align: "right",
      className: "px-3",
      render: (_value, row) =>
        canManage ? (
          <RowActionsMenu
            label={`Actions for ${row.name}`}
            items={[
              { key: "access", label: "Access", onSelect: () => void openAcls(row) },
              { key: "rename", label: "Rename", onSelect: () => openRenameFolder(row) },
              {
                key: "delete",
                label: "Delete",
                danger: true,
                confirm: {
                  title: `Delete ${row.name}?`,
                  description: "Only an empty folder can be deleted.",
                  okText: "Delete",
                  cancelText: "Cancel",
                },
                onSelect: () => remove(row),
              },
            ]}
          />
        ) : null,
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    folders,
    query,
    (row, needle) => included(row.name, needle),
  );

  return (
    <AdminTabLayout
      title="Folders"
      description="Organize tasks into folders and control built-in example visibility."
      actions={
        canManage ? (
          <Button type="primary" onClick={openCreateFolder}>
            + Create folder
          </Button>
        ) : undefined
      }
    >
      <BuiltinExamplesCard embedded />
      {error ? (
        <div className="px-4 pt-4">
          <Alert type="error" showIcon title={error} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <ListSearch label="Search folders" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {folders.length}
        </span>
      </div>
      <div className="overflow-hidden">
        <Table<FolderRow>
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={visible}
          pagination={false}
          locale={{
            emptyText: query.trim() ? "No folders match this search" : "No folders yet",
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
        title={aclFolder ? `Access · ${aclFolder.name}` : "Folder access"}
        open={aclFolder !== null}
        width={680}
        okText="Save access"
        cancelText="Cancel"
        onCancel={() => setAclFolder(null)}
        onOk={() => void saveAcls()}
        destroyOnHidden
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2">
            {acls.length === 0 ? <span className="text-xs text-fg-muted">No entries. Default deny.</span> : null}
            {acls.map((entry, index) => (
              <div key={`${entry.subject_type}-${entry.subject_id}-${entry.role_id}-${index}`} className="flex flex-wrap items-center gap-2 text-xs">
                <Tag>{entry.subject_type}</Tag>
                <span className="font-mono">{entry.subject_id}</span>
                <Select<number>
                  loading={loading}
                  value={entry.role_id}
                  options={roles.map((role) => ({ value: role.id, label: role.name }))}
                  onChange={(value) =>
                    setAcls((current) =>
                      current.map((item, itemIndex) =>
                        itemIndex === index ? { ...item, role_id: value } : item,
                      ),
                    )
                  }
                  style={{ width: 150 }}
                />
                <Select<"allow" | "deny">
                  value={entry.effect}
                  options={[
                    { value: "allow", label: "Allow" },
                    { value: "deny", label: "Deny" },
                  ]}
                  onChange={(value) =>
                    setAcls((current) =>
                      current.map((item, itemIndex) =>
                        itemIndex === index ? { ...item, effect: value } : item,
                      ),
                    )
                  }
                  style={{ width: 110 }}
                />
                <Button
                  type="link"
                  danger
                  size="small"
                  className="px-0"
                  onClick={() => setAcls((current) => current.filter((_item, itemIndex) => itemIndex !== index))}
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>
          <div className="border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              <Select<"user" | "team">
                value={draft.subject_type}
                options={[
                  { value: "user", label: "User" },
                  { value: "team", label: "Team" },
                ]}
                onChange={(value) => setDraft((current) => ({ ...current, subject_type: value }))}
                style={{ width: 88 }}
              />
              {draft.subject_type === "team" ? (
                <Select<number>
                  aria-label="ACL team"
                  loading={loading}
                  value={Number(draft.subject_id) || undefined}
                  placeholder="Team"
                  showSearch
                  options={teams.map((team) => ({ value: team.id, label: team.name }))}
                  onChange={(value) => setDraft((current) => ({ ...current, subject_id: String(value) }))}
                  style={{ width: 164 }}
                />
              ) : (
                <Select<string>
                  aria-label="ACL username"
                  loading={loading}
                  value={draft.subject_id || undefined}
                  placeholder="Enabled user"
                  showSearch
                  options={users.map((user) => ({
                    value: user.username,
                    label: user.username,
                  }))}
                  onChange={(value) => setDraft((current) => ({ ...current, subject_id: value ?? "" }))}
                  style={{ width: 164 }}
                />
              )}
              <Select<number>
                loading={loading}
                value={draft.role_id}
                options={roles.map((role) => ({ value: role.id, label: role.name }))}
                onChange={(value) => setDraft((current) => ({ ...current, role_id: value }))}
                style={{ width: 132 }}
              />
              <Select<"allow" | "deny">
                value={draft.effect}
                options={[
                  { value: "allow", label: "Allow" },
                  { value: "deny", label: "Deny" },
                ]}
                onChange={(value) => setDraft((current) => ({ ...current, effect: value }))}
                style={{ width: 92 }}
              />
              <Button size="small" className="shrink-0 whitespace-nowrap" onClick={addDraft}>
                Add entry
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        title="Create folder"
        open={createOpen}
        okText="Create folder"
        cancelText="Cancel"
        confirmLoading={saving}
        onCancel={() => {
          if (saving) return;
          setCreateOpen(false);
          setName("");
        }}
        onOk={() => void create()}
        destroyOnHidden
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-fg-secondary">
            Folder name
            <Input
              aria-label="Folder name"
              autoFocus
              maxLength={255}
              placeholder="Folder name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        </form>
      </Modal>
      <Modal
        title="Rename folder"
        open={renameFolder !== null}
        okText="Save name"
        cancelText="Cancel"
        confirmLoading={renameFolderSaving}
        onCancel={() => {
          if (!renameFolderSaving) setRenameFolder(null);
        }}
        onOk={() => void rename()}
        destroyOnHidden
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <Input
            aria-label="Folder name"
            autoFocus
            maxLength={255}
            value={renameFolderName}
            onChange={(event) => setRenameFolderName(event.target.value)}
          />
        </form>
      </Modal>
    </AdminTabLayout>
  );
}
