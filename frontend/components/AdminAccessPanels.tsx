"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { ListPager } from "@/components/ListPager";
import { ListSearch } from "@/components/ListSearch";
import {
  Alert,
  App,
  Button,
  Checkbox,
  Input,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { clampPage, pageSlice } from "@/lib/pagination";

const LIST_PAGE_SIZE = 10;

const PERMISSIONS = [
  ["task.view", "View"],
  ["task.trigger", "Trigger"],
  ["task.cancel", "Cancel"],
  ["task.clear", "Clear"],
  ["task.edit", "Edit"],
  ["task.publish", "Publish"],
  ["task.delete", "Delete"],
  ["task.manage_access", "Manage access"],
] as const;

type RoleRow = {
  id: number;
  name: string;
  permissions: string[];
  is_system: boolean;
  in_use: number;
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
type LocalUserRow = {
  id: number;
  username: string;
  is_global_admin: boolean;
  created_at: string | null;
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

export function LocalUsersPanel() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<LocalUserRow[]>([]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    const response = await apiFetch("/local-users");
    const body = await readJson(response);
    if (!response.ok) {
      setRows([]);
      setError(explain(body, response.status));
      return;
    }
    setError(null);
    setRows(Array.isArray(body) ? (body as LocalUserRow[]) : []);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function create() {
    if (!username.trim() || password.length < 6) {
      message.error("Username and a password of at least 6 characters are required");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch("/local-users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: username.trim(),
          password,
          is_global_admin: isAdmin,
        }),
      });
      const body = await readJson(response);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("Local user created");
      setUsername("");
      setPassword("");
      setIsAdmin(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function toggleAdmin(row: LocalUserRow, value: boolean) {
    const response = await apiFetch(`/local-users/${row.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ is_global_admin: value }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  async function remove(row: LocalUserRow) {
    const response = await apiFetch(`/local-users/${row.id}`, { method: "DELETE" });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  const columns: TableColumnsType<LocalUserRow> = [
    { title: "Username", dataIndex: "username" },
    {
      title: "Global admin",
      key: "admin",
      width: 150,
      render: (_value, row) => (
        <Switch
          aria-label={`Global admin for ${row.username}`}
          checked={row.is_global_admin}
          onChange={(checked) => void toggleAdmin(row, checked)}
        />
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 110,
      render: (_value, row) => (
        <Popconfirm
          title={`Delete ${row.username}?`}
          okText="Delete"
          cancelText="Cancel"
          okButtonProps={{ danger: true }}
          onConfirm={() => remove(row)}
        >
          <Button type="link" danger size="small" className="px-0">
            Delete
          </Button>
        </Popconfirm>
      ),
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    rows,
    query,
    (row, needle) => included(row.username, needle),
  );

  return (
    <div className="p-4">
      <Typography.Paragraph type="secondary" className="mt-0">
        Password accounts for deployments without LDAP. They are ordinary identities unless marked
        global admin.
      </Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} className="mb-3" /> : null}
      <Space className="mb-3" wrap>
        <Input
          aria-label="Local username"
          placeholder="Username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          style={{ width: 200 }}
        />
        <Input
          aria-label="Local password"
          placeholder="Password (min 6)"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          style={{ width: 200 }}
        />
        <Checkbox checked={isAdmin} onChange={(event) => setIsAdmin(event.target.checked)}>
          Global admin
        </Checkbox>
        <Button type="primary" loading={saving} onClick={() => void create()}>
          Add local user
        </Button>
      </Space>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ListSearch label="Search local users" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {rows.length}
        </span>
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
        <Table<LocalUserRow>
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={visible}
          pagination={false}
          locale={{
            emptyText: query.trim()
              ? "No local users match this search"
              : "No local users yet",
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

export function TeamsPanel({ canCreate }: { canCreate: boolean }) {
  const { message } = App.useApp();
  const [teams, setTeams] = useState<TeamRow[]>([]);
  const [name, setName] = useState("");
  const [memberDrafts, setMemberDrafts] = useState<Record<number, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    const response = await apiFetch("/teams");
    const body = await readJson(response);
    if (!response.ok) {
      setTeams([]);
      setError(explain(body, response.status));
      return;
    }
    setError(null);
    setTeams(Array.isArray(body) ? (body as TeamRow[]) : []);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function createTeam() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const response = await apiFetch("/teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      if (!response.ok) {
        message.error(explain(await readJson(response), response.status));
        return;
      }
      setName("");
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function rename(row: TeamRow) {
    const next = window.prompt("Team name", row.name);
    if (!next || next.trim() === row.name) return;
    const response = await apiFetch(`/teams/${row.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: next.trim() }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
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
      render: (_value, row) => (
        <div>
          <div className="font-medium">{row.name}</div>
          <div className="text-xs text-fg-muted">
            {row.members.length} member{row.members.length === 1 ? "" : "s"}
            {row.is_team_admin ? " · you are a team admin" : ""}
          </div>
        </div>
      ),
    },
    {
      title: "Members",
      key: "members",
      render: (_value, row) => (
        <div className="flex flex-col gap-2">
          {row.members.length === 0 ? <span className="text-xs text-fg-muted">No members</span> : null}
          {row.members.map((member) => (
            <div key={member.id} className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono">{member.username}</span>
              {member.is_team_admin ? <Tag color="blue">Team admin</Tag> : null}
              {canCreate ? (
                <Switch
                  aria-label={`Team admin for ${member.username}`}
                  checked={member.is_team_admin}
                  onChange={(checked) => void setTeamAdmin(row, member, checked)}
                />
              ) : null}
              {row.can_manage_members && (canCreate || !member.is_team_admin) ? (
                <Popconfirm
                  title={`Remove ${member.username}?`}
                  okText="Remove"
                  cancelText="Cancel"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => removeMember(row, member)}
                >
                  <Button type="link" danger size="small" className="px-0">
                    Remove
                  </Button>
                </Popconfirm>
              ) : null}
            </div>
          ))}
          {row.can_manage_members ? (
            <Space size={4}>
              <Input
                aria-label={`Add member to ${row.name}`}
                placeholder="Username (LDAP allowed)"
                value={memberDrafts[row.id] ?? ""}
                onChange={(event) =>
                  setMemberDrafts((current) => ({ ...current, [row.id]: event.target.value }))
                }
                style={{ width: 220 }}
              />
              <Button size="small" onClick={() => void addMember(row)}>
                Add
              </Button>
            </Space>
          ) : null}
        </div>
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 140,
      render: (_value, row) =>
        canCreate ? (
          <Space size={4}>
            <Button type="link" size="small" className="px-0" onClick={() => void rename(row)}>
              Rename
            </Button>
            <Popconfirm
              title={`Delete ${row.name}?`}
              okText="Delete"
              cancelText="Cancel"
              okButtonProps={{ danger: true }}
              onConfirm={() => remove(row)}
            >
              <Button type="link" danger size="small" className="px-0">
                Delete
              </Button>
            </Popconfirm>
          </Space>
        ) : null,
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    teams,
    query,
    (row, needle) =>
      included(row.name, needle) ||
      row.members.some((member) => included(member.username, needle)),
  );

  return (
    <div className="p-4">
      <Typography.Paragraph type="secondary" className="mt-0">
        Teams are membership only. A team admin can add and remove teammates, including an LDAP
        username before that person first signs in; access to folders and tasks stays with a global
        admin.
      </Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} className="mb-3" /> : null}
      {canCreate ? (
        <Space className="mb-3" wrap>
          <Input
            aria-label="Team name"
            placeholder="Team name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            style={{ width: 240 }}
          />
          <Button type="primary" loading={saving} onClick={() => void createTeam()}>
            Create team
          </Button>
        </Space>
      ) : null}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ListSearch label="Search teams" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {teams.length}
        </span>
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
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
    </div>
  );
}

export function RolesPanel({ canManage }: { canManage: boolean }) {
  const { message } = App.useApp();
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>(["task.view"]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    const response = await apiFetch("/roles");
    const body = await readJson(response);
    if (!response.ok) {
      setError(explain(body, response.status));
      return;
    }
    setError(null);
    setRoles(Array.isArray(body) ? (body as RoleRow[]) : []);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function create() {
    if (!name.trim()) return;
    const response = await apiFetch("/roles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: name.trim(), permissions: picked }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    setName("");
    setPicked(["task.view"]);
    await load();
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
    await load();
  }

  async function remove(row: RoleRow) {
    const response = await apiFetch(`/roles/${row.id}`, { method: "DELETE" });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
  }

  const columns: TableColumnsType<RoleRow> = [
    {
      title: "Role",
      key: "role",
      render: (_value, row) => (
        <div>
          <div className="flex items-center gap-2 font-medium">
            {row.name}
            {row.is_system ? <Tag color="gold">System</Tag> : null}
          </div>
          <div className="text-xs text-fg-muted">Used by {row.in_use} ACL entr{row.in_use === 1 ? "y" : "ies"}</div>
        </div>
      ),
    },
    {
      title: "Permissions",
      key: "permissions",
      render: (_value, row) => (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {PERMISSIONS.map(([key, label]) => (
            <Checkbox
              key={key}
              checked={row.permissions.includes(key)}
              disabled={row.is_system}
              onChange={(event) => {
                const next = event.target.checked
                  ? [...row.permissions, key]
                  : row.permissions.filter((item) => item !== key);
                setRoles((current) =>
                  current.map((item) =>
                    item.id === row.id ? { ...item, permissions: next } : item,
                  ),
                );
              }}
            >
              {label}
            </Checkbox>
          ))}
          {!row.is_system ? (
            <Button size="small" onClick={() => void savePermissions(row, row.permissions)}>
              Save
            </Button>
          ) : null}
        </div>
      ),
    },
    {
      title: "Actions",
      key: "actions",
      width: 100,
      render: (_value, row) =>
        !row.is_system ? (
          <Popconfirm
            title={`Delete ${row.name}?`}
            okText="Delete"
            cancelText="Cancel"
            okButtonProps={{ danger: true }}
            onConfirm={() => remove(row)}
          >
            <Button type="link" danger size="small" className="px-0">
              Delete
            </Button>
          </Popconfirm>
        ) : null,
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    roles,
    query,
    (row, needle) => included(row.name, needle),
  );

  return (
    <div className="p-4">
      <Typography.Paragraph type="secondary" className="mt-0">
        Eight atomic task permissions. Viewer, Runner, Operator, and Editor are protected defaults.
        A custom role can be edited or deleted while no ACL references it.
      </Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} className="mb-3" /> : null}
      {canManage ? (
        <Space className="mb-3" wrap>
          <Input
            aria-label="Custom role name"
            placeholder="Custom role name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            style={{ width: 220 }}
          />
          {PERMISSIONS.map(([key, label]) => (
            <Checkbox
              key={key}
              checked={picked.includes(key)}
              onChange={(event) =>
                setPicked((current) =>
                  event.target.checked
                    ? [...current, key]
                    : current.filter((item) => item !== key),
                )
              }
            >
              {label}
            </Checkbox>
          ))}
          <Button type="primary" onClick={() => void create()}>
            Create role
          </Button>
        </Space>
      ) : null}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ListSearch label="Search roles" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {roles.length}
        </span>
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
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
  );
}

export function FoldersPanel({ canManage }: { canManage: boolean }) {
  const { message } = App.useApp();
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [teams, setTeams] = useState<TeamRow[]>([]);
  const [name, setName] = useState("");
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
    const [folderResponse, roleResponse, teamResponse] = await Promise.all([
      apiFetch("/folders"),
      apiFetch("/roles"),
      apiFetch("/teams"),
    ]);
    const folderBody = await readJson(folderResponse);
    const roleBody = await readJson(roleResponse);
    const teamBody = await readJson(teamResponse);
    if (!folderResponse.ok) {
      setError(explain(folderBody, folderResponse.status));
      return;
    }
    setError(null);
    setFolders(Array.isArray(folderBody) ? (folderBody as FolderRow[]) : []);
    const roleRows = Array.isArray(roleBody) ? (roleBody as RoleRow[]) : [];
    setRoles(roleRows);
    setTeams(Array.isArray(teamBody) ? (teamBody as TeamRow[]) : []);
    setDraft((current) => ({
      ...current,
      role_id: roleRows.some((row) => row.id === current.role_id)
        ? current.role_id
        : (roleRows[0]?.id ?? 1),
    }));
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function create() {
    if (!name.trim()) return;
    const response = await apiFetch("/folders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    setName("");
    await load();
  }

  async function rename(row: FolderRow) {
    const next = window.prompt("Folder name", row.name);
    if (!next || next.trim() === row.name) return;
    const response = await apiFetch(`/folders/${row.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: next.trim() }),
    });
    if (!response.ok) {
      message.error(explain(await readJson(response), response.status));
      return;
    }
    await load();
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
      width: 240,
      render: (_value, row) =>
        canManage ? (
          <Space size={4}>
            <Button type="link" size="small" className="px-0" onClick={() => void openAcls(row)}>
              Access
            </Button>
            <Button type="link" size="small" className="px-0" onClick={() => void rename(row)}>
              Rename
            </Button>
            <Popconfirm
              title={`Delete ${row.name}?`}
              description="Only an empty folder can be deleted."
              okText="Delete"
              cancelText="Cancel"
              okButtonProps={{ danger: true }}
              onConfirm={() => remove(row)}
            >
              <Button type="link" danger size="small" className="px-0">
                Delete
              </Button>
            </Popconfirm>
          </Space>
        ) : null,
    },
  ];

  const { filtered, visible, page, setPage } = usePagedRows(
    folders,
    query,
    (row, needle) => included(row.name, needle),
  );

  return (
    <div className="p-4">
      <Typography.Paragraph type="secondary" className="mt-0">
        One folder per task at most. A folder ACL grants a role to a user or team; a task ACL
        overrides it.
      </Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} className="mb-3" /> : null}
      {canManage ? (
        <Space className="mb-3" wrap>
          <Input
            aria-label="Folder name"
            placeholder="Folder name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            style={{ width: 240 }}
          />
          <Button type="primary" onClick={() => void create()}>
            Create folder
          </Button>
        </Space>
      ) : null}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ListSearch label="Search folders" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
        <span className="text-xs tabular-nums text-fg-muted">
          {filtered.length} of {folders.length}
        </span>
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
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

      {aclFolder ? (
        <div className="mt-4 rounded-lg border border-border p-4">
          <div className="mb-2 flex items-center justify-between">
            <Typography.Title level={5} className="m-0 text-base">
              Access · {aclFolder.name}
            </Typography.Title>
            <Space>
              <Button size="small" onClick={() => setAclFolder(null)}>
                Cancel
              </Button>
              <Button type="primary" size="small" onClick={() => void saveAcls()}>
                Save access
              </Button>
            </Space>
          </div>
          <div className="mb-3 flex flex-col gap-2">
            {acls.length === 0 ? <span className="text-xs text-fg-muted">No entries. Default deny.</span> : null}
            {acls.map((entry, index) => (
              <div key={`${entry.subject_type}-${entry.subject_id}-${entry.role_id}-${index}`} className="flex items-center gap-2 text-xs">
                <Tag>{entry.subject_type}</Tag>
                <span className="font-mono">{entry.subject_id}</span>
                <Select<number>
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
          <Space wrap>
            <Select<"user" | "team">
              value={draft.subject_type}
              options={[
                { value: "user", label: "User" },
                { value: "team", label: "Team" },
              ]}
              onChange={(value) => setDraft((current) => ({ ...current, subject_type: value }))}
              style={{ width: 100 }}
            />
            {draft.subject_type === "team" ? (
              <Select<number>
                value={Number(draft.subject_id) || undefined}
                placeholder="Team"
                options={teams.map((team) => ({ value: team.id, label: team.name }))}
                onChange={(value) => setDraft((current) => ({ ...current, subject_id: String(value) }))}
                style={{ width: 180 }}
              />
            ) : (
              <Input
                aria-label="ACL username"
                placeholder="Username"
                value={draft.subject_id}
                onChange={(event) => setDraft((current) => ({ ...current, subject_id: event.target.value }))}
                style={{ width: 180 }}
              />
            )}
            <Select<number>
              value={draft.role_id}
              options={roles.map((role) => ({ value: role.id, label: role.name }))}
              onChange={(value) => setDraft((current) => ({ ...current, role_id: value }))}
              style={{ width: 150 }}
            />
            <Select<"allow" | "deny">
              value={draft.effect}
              options={[
                { value: "allow", label: "Allow" },
                { value: "deny", label: "Deny" },
              ]}
              onChange={(value) => setDraft((current) => ({ ...current, effect: value }))}
              style={{ width: 110 }}
            />
            <Button size="small" onClick={addDraft}>
              Add entry
            </Button>
          </Space>
        </div>
      ) : null}
    </div>
  );
}
