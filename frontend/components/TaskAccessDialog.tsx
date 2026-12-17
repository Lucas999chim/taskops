"use client";

import { useCallback, useEffect, useState } from "react";

import { App, Button, Select, Space, Tag } from "@/components/ui/kit";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";

type RoleRow = { id: number; name: string; permissions: string[]; is_system: boolean };
type TeamRow = { id: number; name: string };
type UserRow = { username: string; is_active: boolean };
type AclRow = {
  subject_type: "user" | "team";
  subject_id: string;
  role_id: number;
  effect: "allow" | "deny";
};
type Draft = {
  subject_type: "user" | "team";
  subject_id: string;
  role_id: number;
  effect: "allow" | "deny";
};

export function TaskAccessDialog({
  dagId,
  folderId,
  open,
  onOpenChange,
  onSaved,
}: {
  dagId?: number;
  folderId?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}) {
  const { message } = App.useApp();
  const isFolder = folderId !== undefined;
  const endpoint = isFolder ? `/folders/${folderId}` : `/dags/${dagId}`;
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [teams, setTeams] = useState<TeamRow[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [acls, setAcls] = useState<AclRow[]>([]);
  const [draft, setDraft] = useState<Draft>({
    subject_type: "user",
    subject_id: "",
    role_id: 1,
    effect: "allow",
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [aclResponse, roleResponse, teamResponse, userResponse] = await Promise.all([
        apiFetch(`${endpoint}/acls`),
        apiFetch("/roles"),
        apiFetch("/teams"),
        apiFetch("/users"),
      ]);
      const aclBody = await aclResponse.json().catch(() => null);
      const roleBody = await roleResponse.json().catch(() => null);
      const teamBody = await teamResponse.json().catch(() => null);
      const userBody = await userResponse.json().catch(() => null);
      if (!aclResponse.ok) {
        message.error(
          aclBody && typeof aclBody === "object" && "detail" in aclBody
            ? String((aclBody as { detail: unknown }).detail)
            : isFolder
              ? "Could not load folder access"
              : "Could not load task access",
        );
        return;
      }
      const roleRows = Array.isArray(roleBody) ? (roleBody as RoleRow[]) : [];
      setRoles(roleRows);
      setTeams(Array.isArray(teamBody) ? (teamBody as TeamRow[]) : []);
      setUsers(
        Array.isArray(userBody)
          ? (userBody as UserRow[]).filter(
              (row) =>
                row &&
                typeof row.username === "string" &&
                row.is_active === true,
            )
          : [],
      );
      const entries =
        aclBody && typeof aclBody === "object" && "entries" in aclBody
          ? ((aclBody as { entries: AclRow[] }).entries ?? [])
          : [];
      setAcls(
        entries.map((entry) => ({
          subject_type: entry.subject_type,
          subject_id: entry.subject_id,
          role_id: entry.role_id,
          effect: entry.effect,
        })),
      );
      setDraft((current) => ({
        ...current,
        role_id: roleRows.some((row) => row.id === current.role_id)
          ? current.role_id
          : (roleRows[0]?.id ?? 1),
      }));
    } finally {
      setLoading(false);
    }
  }, [endpoint, isFolder, message]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load, open]);

  async function save() {
    setSaving(true);
    try {
      const response = await apiFetch(`${endpoint}/acls`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entries: acls }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(
          body && typeof body === "object" && "detail" in body
            ? String((body as { detail: unknown }).detail)
            : isFolder
              ? "Could not save folder access"
              : "Could not save task access",
        );
        return;
      }
      message.success(isFolder ? "Folder access saved" : "Task access saved");
      onOpenChange(false);
      onSaved?.();
    } finally {
      setSaving(false);
    }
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{isFolder ? "Folder access" : "Task access"}</DialogTitle>
          <DialogDescription>
            {isFolder
              ? "A folder ACL grants roles to users and teams. Tasks inside inherit it unless a task ACL overrides it. A global admin always has full access."
              : "A task ACL overrides any folder inheritance. Default deny: only the entries below can reach this task. A global admin always has full access."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            {loading ? <span className="text-xs text-fg-muted">Loading…</span> : null}
            {!loading && acls.length === 0 ? (
              <span className="text-xs text-fg-muted">
                {isFolder ? "No folder entries." : "No task entries. Folder access still applies."}
              </span>
            ) : null}
            {acls.map((entry, index) => (
              <div key={`${entry.subject_type}-${entry.subject_id}-${index}`} className="flex flex-wrap items-center gap-2 text-xs">
                <Tag>{entry.subject_type}</Tag>
                <span className="min-w-24 font-mono">{entry.subject_id}</span>
                <Select<number>
                  aria-label="ACL role"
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
                  aria-label="ACL effect"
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
                  onClick={() =>
                    setAcls((current) =>
                      current.filter((_item, itemIndex) => itemIndex !== index),
                    )
                  }
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>
          <div className="rounded-lg border border-border p-3">
            <Space wrap>
              <Select<"user" | "team">
                aria-label="ACL subject type"
                value={draft.subject_type}
                options={[
                  { value: "user", label: "User" },
                  { value: "team", label: "Team" },
                ]}
                onChange={(value) =>
                  setDraft((current) => ({ ...current, subject_type: value, subject_id: "" }))
                }
                style={{ width: 100 }}
              />
              {draft.subject_type === "team" ? (
                <Select<number>
                  aria-label="ACL team"
                  loading={loading}
                  value={Number(draft.subject_id) || undefined}
                  placeholder="Team"
                  showSearch
                  options={teams.map((team) => ({ value: team.id, label: team.name }))}
                  onChange={(value) =>
                    setDraft((current) => ({ ...current, subject_id: String(value) }))
                  }
                  style={{ width: 180 }}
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
                  onChange={(value) =>
                    setDraft((current) => ({ ...current, subject_id: value ?? "" }))
                  }
                  style={{ width: 180 }}
                />
              )}
              <Select<number>
                aria-label="New ACL role"
                loading={loading}
                value={draft.role_id}
                options={roles.map((role) => ({ value: role.id, label: role.name }))}
                onChange={(value) => setDraft((current) => ({ ...current, role_id: value }))}
                style={{ width: 150 }}
              />
              <Select<"allow" | "deny">
                aria-label="New ACL effect"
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
        </DialogBody>
        <DialogFooter>
          <Button type="default" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={saving || loading}>
            Save access
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
