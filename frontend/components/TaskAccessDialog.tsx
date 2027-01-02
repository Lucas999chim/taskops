"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { App, Button, Input, Select, Tag } from "@/components/ui/kit";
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
type SubjectType = "user" | "team";
type AclRow = {
  id?: number;
  subject_type: SubjectType;
  subject_id: string;
  subject_label?: string;
  role_id: number;
  role_name?: string;
};
type EntryDraft = {
  subject_type: SubjectType;
  subject_id: string;
  role_id: number | null;
};

function sameSubject(
  left: { subject_type: SubjectType; subject_id: string },
  right: { subject_type: SubjectType; subject_id: string },
): boolean {
  return (
    left.subject_type === right.subject_type &&
    left.subject_id.trim() === right.subject_id.trim()
  );
}

function entryLabel(entry: AclRow, teams: TeamRow[]): string {
  if (entry.subject_type === "user") {
    return entry.subject_label || entry.subject_id;
  }
  const numericId = Number(entry.subject_id);
  const team = Number.isFinite(numericId)
    ? teams.find((row) => row.id === numericId)
    : undefined;
  if (team) return team.name;
  if (
    entry.subject_label &&
    entry.subject_label !== entry.subject_id &&
    !/^\d+$/.test(entry.subject_label)
  ) {
    return entry.subject_label;
  }
  return `Team #${entry.subject_id}`;
}

export function TaskAccessDialog({
  dagId,
  folderId,
  folderName,
  open,
  onOpenChange,
  onSaved,
}: {
  dagId?: number;
  folderId?: number;
  folderName?: string;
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
  const [draft, setDraft] = useState<EntryDraft>({
    subject_type: "user",
    subject_id: "",
    role_id: null,
  });
  const [filter, setFilter] = useState("");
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
          id: entry.id,
          subject_type: entry.subject_type,
          subject_id: entry.subject_id,
          subject_label: entry.subject_label,
          role_id: entry.role_id,
          role_name: entry.role_name,
        })),
      );
      setFilter("");
      setDraft((current) => ({
        ...current,
        role_id:
          current.role_id !== null && roleRows.some((row) => row.id === current.role_id)
            ? current.role_id
            : (roleRows[0]?.id ?? null),
      }));
    } finally {
      setLoading(false);
    }
  }, [endpoint, isFolder, message]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      setFilter("");
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load, open]);

  const needle = filter.trim().toLowerCase();
  const filteredAcls = useMemo(() => {
    if (!needle) return acls;
    return acls.filter((entry) => {
      const label = entryLabel(entry, teams);
      const role = roles.find((row) => row.id === entry.role_id)?.name ?? entry.role_name ?? "";
      return `${label} ${entry.subject_id} ${entry.subject_type} ${role}`
        .toLowerCase()
        .includes(needle);
    });
  }, [acls, needle, roles, teams]);

  const subjectOptions = useMemo(() => {
    const taken = new Set(
      acls
        .filter((entry) => entry.subject_type === draft.subject_type)
        .map((entry) => entry.subject_id.trim()),
    );
    if (draft.subject_type === "team") {
      return teams
        .filter((team) => !taken.has(String(team.id)))
        .map((team) => ({ value: String(team.id), label: team.name }));
    }
    return users
      .filter((user) => !taken.has(user.username))
      .map((user) => ({ value: user.username, label: user.username }));
  }, [acls, draft.subject_type, teams, users]);

  const duplicateDraft = acls.some((entry) => sameSubject(entry, draft));
  const entryCountLabel =
    needle && filteredAcls.length !== acls.length
      ? `${filteredAcls.length} of ${acls.length} entries`
      : `${acls.length} ${acls.length === 1 ? "entry" : "entries"}`;

  async function save() {
    if (saving) return;
    if (acls.some((entry, index) => acls.findIndex((other) => sameSubject(entry, other)) !== index)) {
      message.error("Duplicate subject entries are not allowed");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch(`${endpoint}/acls`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          entries: acls.map(({ subject_type, subject_id, role_id }) => ({
            subject_type,
            subject_id: subject_id.trim(),
            role_id,
          })),
        }),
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
    const subject = draft.subject_id.trim();
    if (!subject) {
      message.error("Subject is required");
      return;
    }
    if (draft.role_id === null) {
      message.error("Role is required");
      return;
    }
    const roleId = draft.role_id;
    if (acls.some((entry) => sameSubject(entry, { subject_type: draft.subject_type, subject_id: subject }))) {
      message.error(
        draft.subject_type === "team"
          ? "This team is already in the list"
          : "This user is already in the list",
      );
      return;
    }
    setAcls((current) => {
      if (current.some((entry) => sameSubject(entry, { subject_type: draft.subject_type, subject_id: subject }))) {
        return current;
      }
      return [
        ...current,
        {
          subject_type: draft.subject_type,
          subject_id: subject,
          role_id: roleId,
        },
      ];
    });
    setDraft((current) => ({ ...current, subject_id: "" }));
  }

  function updateRole(target: AclRow, roleId: number) {
    setAcls((current) =>
      current.map((entry) =>
        sameSubject(entry, target) ? { ...entry, role_id: roleId } : entry,
      ),
    );
  }

  function removeEntry(target: AclRow) {
    setAcls((current) => current.filter((entry) => !sameSubject(entry, target)));
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isFolder
              ? folderName
                ? `Access · ${folderName}`
                : "Folder access"
              : "Task access"}
          </DialogTitle>
          <DialogDescription>
            {isFolder
              ? "A folder ACL grants one role per user or team. Tasks inside inherit it unless a task ACL overrides it. A global admin always has full access."
              : "A task ACL overrides any folder inheritance. Default deny: only the entries below can reach this task, with one role per user or team. A global admin always has full access."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <div className="rounded-lg border border-border p-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Select<SubjectType>
                aria-label="ACL subject type"
                value={draft.subject_type}
                options={[
                  { value: "user", label: "User" },
                  { value: "team", label: "Team" },
                ]}
                onChange={(value: SubjectType) =>
                  setDraft((current) => ({
                    ...current,
                    subject_type: value,
                    subject_id: "",
                  }))
                }
                style={{ width: 96 }}
              />
              <Select<string>
                key={draft.subject_type}
                aria-label={draft.subject_type === "team" ? "ACL team" : "ACL username"}
                loading={loading}
                value={draft.subject_id || undefined}
                placeholder={draft.subject_type === "team" ? "Search team" : "Search user"}
                showSearch
                options={subjectOptions}
                onChange={(value) =>
                  setDraft((current) => ({ ...current, subject_id: value ?? "" }))
                }
                style={{ width: 196 }}
              />
              <Select<number>
                aria-label="New ACL role"
                loading={loading}
                value={loading || roles.length === 0 || draft.role_id === null ? undefined : draft.role_id}
                placeholder={loading ? "Loading…" : "Select role"}
                options={roles.map((role) => ({ value: role.id, label: role.name }))}
                onChange={(value: number) =>
                  setDraft((current) => ({ ...current, role_id: value }))
                }
                style={{ width: 132 }}
              />
              <Button
                size="small"
                className="shrink-0 whitespace-nowrap"
                disabled={loading || !draft.subject_id.trim() || draft.role_id === null || duplicateDraft}
                onClick={addDraft}
              >
                Add entry
              </Button>
            </div>
            <p className="mt-2 text-[11px] text-fg-muted">
              Pick an active user or team not already on the list. Adding the same user or team twice is blocked.
            </p>
          </div>

          <div
            data-testid="access-entries-region"
            className="flex min-h-[168px] flex-col gap-3"
          >
            {loading ? (
              <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-fg-muted">
                Loading…
              </div>
            ) : acls.length === 0 ? (
              <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-fg-muted">
                {isFolder ? "No folder entries. Default deny." : "No task entries. Folder access still applies."}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label="Search access entries"
                    className="h-8 min-w-0 flex-1 text-xs"
                    placeholder="Search by user, team, or role"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                  />
                  <span
                    data-testid="access-entry-count"
                    className="text-xs tabular-nums text-fg-muted"
                  >
                    {entryCountLabel}
                  </span>
                </div>
                <div
                  data-testid="access-entry-list"
                  className="flex min-h-[124px] max-h-72 flex-1 flex-col gap-1 overflow-y-auto rounded-lg border border-border p-1.5"
                >
                  {filteredAcls.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center px-3 py-6 text-center text-xs text-fg-muted">
                      No matching entries
                    </div>
                  ) : (
                    filteredAcls.map((entry) => {
                      const label = entryLabel(entry, teams);
                      return (
                        <div
                          key={`${entry.subject_type}:${entry.subject_id}`}
                          data-testid="access-entry-row"
                          className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-surface-2"
                        >
                          <Tag className="shrink-0">
                            {entry.subject_type === "team" ? "Team" : "User"}
                          </Tag>
                          <span
                            className="min-w-0 flex-1 truncate font-medium text-foreground"
                            title={label}
                          >
                            {label}
                          </span>
                          <Select<number>
                            aria-label={`Role for ${label}`}
                            loading={loading}
                            value={entry.role_id}
                            options={roles.map((role) => ({
                              value: role.id,
                              label: role.name,
                            }))}
                            onChange={(value: number) => updateRole(entry, value)}
                            style={{ width: 140 }}
                          />
                          <Button
                            type="link"
                            danger
                            size="small"
                            className="shrink-0 whitespace-nowrap px-0"
                            aria-label={`Remove ${label}`}
                            onClick={() => removeEntry(entry)}
                          >
                            Remove
                          </Button>
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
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
