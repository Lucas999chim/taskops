"use client";

import { Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { Forbidden } from "@/components/Forbidden";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Alert,
  App,
  Button,
  Empty,
  Input,
  RowActionsMenu,
  Select,
  Switch,
  Table,
  Tag,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import {
  FacetedFilterBar,
  optionCounts,
  type FacetField,
} from "@/components/ui/FacetedFilterBar";
import { apiFetch } from "@/lib/api";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import {
  canManageAllVariables,
  canReadVariables,
  canWriteVariable,
} from "@/lib/session";
import {
  emptyVariableDraft,
  facetedVariables,
  parseVariableReferences,
  parseVariableTeams,
  parseVariables,
  variableCreateBody,
  variableDisplayValue,
  variableError,
  variableKeyError,
  variableKindValue,
  variablePage,
  variablePatchBody,
  variableScopeLabel,
  variableScopeValue,
  type VariableDraft,
  type VariableReferences,
  type VariableRow,
  type VariableTeamOption,
} from "@/lib/variables";

type EditorState = { mode: "create" } | { mode: "edit"; row: VariableRow } | null;

export function VariablesView() {
  const { me, ready } = useSession();
  const { message } = App.useApp();
  const [rows, setRows] = useState<VariableRow[]>(
    () => getQueryCache<VariableRow[]>("variables:list") ?? [],
  );
  const [teams, setTeams] = useState<VariableTeamOption[]>(
    () => getQueryCache<VariableTeamOption[]>("variables:teams") ?? [],
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<VariableRow[]>("variables:list") === undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [scopes, setScopes] = useState<string[]>([]);
  const [kinds, setKinds] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [editor, setEditor] = useState<EditorState>(null);
  const [draft, setDraft] = useState<VariableDraft>(emptyVariableDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<VariableRow | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteRefs, setDeleteRefs] = useState<VariableReferences | null>(null);
  const [deleteRefsLoading, setDeleteRefsLoading] = useState(false);
  const [deleteRefsFailed, setDeleteRefsFailed] = useState(false);
  const deleteRefsSeq = useRef(0);

  const openDelete = useCallback((row: VariableRow) => {
    const seq = deleteRefsSeq.current + 1;
    deleteRefsSeq.current = seq;
    setDeleteError(null);
    setDeleteRefs(null);
    setDeleteRefsFailed(false);
    setDeleteRefsLoading(true);
    setDeleteTarget(row);
    void apiFetch(`/variables/${row.id}/references`)
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        if (deleteRefsSeq.current !== seq) return;
        if (!response.ok) {
          setDeleteRefsFailed(true);
          return;
        }
        const parsed = parseVariableReferences(body);
        if (!parsed) {
          setDeleteRefsFailed(true);
          return;
        }
        setDeleteRefs(parsed);
      })
      .catch(() => {
        if (deleteRefsSeq.current === seq) setDeleteRefsFailed(true);
      })
      .finally(() => {
        if (deleteRefsSeq.current === seq) setDeleteRefsLoading(false);
      });
  }, []);

  const closeDelete = useCallback(() => {
    deleteRefsSeq.current += 1;
    setDeleteTarget(null);
    setDeleteRefs(null);
    setDeleteRefsLoading(false);
    setDeleteRefsFailed(false);
  }, []);

  const allowed = canReadVariables(me);
  const manageAll = canManageAllVariables(me);
  const manageableTeams = useMemo(
    () => (manageAll ? teams : teams.filter((team) => team.is_team_admin)),
    [manageAll, teams],
  );

  const loadVariables = useCallback(async () => {
    const epoch = getQueryCacheEpoch();
    if (getQueryCache("variables:list") === undefined) setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/variables");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        invalidateQueryCacheForStatus("variables:list", response.status);
        setRows([]);
        setError(variableError(body, response.status));
        return;
      }
      const parsed = parseVariables(body);
      if (!parsed) {
        setRows([]);
        setError("Variable list has an unexpected format");
        return;
      }
      setQueryCache("variables:list", parsed, { epoch });
      setRows(parsed);
    } catch (cause: unknown) {
      setRows([]);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadVariables();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadVariables]);

  useEffect(() => {
    let cancelled = false;
    const epoch = getQueryCacheEpoch();
    apiFetch("/teams")
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        if (cancelled || !response.ok) return;
        const parsed = parseVariableTeams(body);
        if (parsed) {
          setQueryCache("variables:teams", parsed, { epoch });
          setTeams(parsed);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const filterTeams = useMemo(() => {
    const map = new Map<number, string>();
    for (const team of teams) map.set(team.id, team.name);
    for (const row of rows) {
      if (row.team_id !== null && !map.has(row.team_id)) {
        map.set(row.team_id, row.team_name?.trim() || `Team #${row.team_id}`);
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [rows, teams]);

  const scopeCounts = useMemo(
    () => optionCounts(rows, (row) => variableScopeValue(row)),
    [rows],
  );
  const kindCounts = useMemo(
    () => optionCounts(rows, (row) => variableKindValue(row)),
    [rows],
  );
  const scopeOptions = useMemo(
    () => [
      { value: "global", label: "Global", count: scopeCounts.get("global") ?? 0 },
      ...filterTeams.map((team) => ({
        value: `team:${team.id}`,
        label: team.name,
        count: scopeCounts.get(`team:${team.id}`) ?? 0,
      })),
    ],
    [filterTeams, scopeCounts],
  );
  const kindOptions = useMemo(
    () => [
      { value: "plain", label: "Plain", count: kindCounts.get("plain") ?? 0 },
      { value: "secret", label: "Secret", count: kindCounts.get("secret") ?? 0 },
    ],
    [kindCounts],
  );
  const fields: FacetField[] = [
    {
      key: "scope",
      label: "Scope",
      ariaLabel: "Scope filter",
      options: scopeOptions,
      selected: scopes,
      onChange: (next) => {
        setScopes(next);
        setPage(1);
      },
    },
    {
      key: "kind",
      label: "Kind",
      ariaLabel: "Kind filter",
      options: kindOptions,
      selected: kinds,
      onChange: (next) => {
        setKinds(next);
        setPage(1);
      },
    },
  ];
  const filtersActive = Boolean(query.trim()) || scopes.length > 0 || kinds.length > 0;

  function resetFilters() {
    setQuery("");
    setScopes([]);
    setKinds([]);
    setPage(1);
  }

  const filtered = useMemo(
    () => facetedVariables(rows, query, scopes, kinds),
    [kinds, query, rows, scopes],
  );
  const { page: safePage, visible } = useMemo(
    () => variablePage(filtered, page),
    [filtered, page],
  );

  const canCreate = manageAll || manageableTeams.length > 0;

  function openCreate() {
    const defaultTeam = manageAll ? null : manageableTeams[0]?.id ?? null;
    setDraft(emptyVariableDraft(defaultTeam));
    setFormError(null);
    setEditor({ mode: "create" });
  }

  function openEdit(row: VariableRow) {
    setDraft({
      key: row.key,
      value: row.is_secret ? "" : row.value ?? "",
      isSecret: row.is_secret,
      description: row.description,
      teamId: row.team_id,
    });
    setFormError(null);
    setEditor({ mode: "edit", row });
  }

  function closeEditor() {
    if (saving) return;
    setEditor(null);
    setFormError(null);
  }

  async function submitEditor() {
    if (!editor) return;
    const editing = editor.mode === "edit" ? editor.row : null;
    if (!editing) {
      const keyProblem = variableKeyError(draft.key);
      if (keyProblem) {
        setFormError(keyProblem);
        return;
      }
      if (draft.value === "") {
        setFormError("Value is required.");
        return;
      }
    }
    if (draft.teamId === null && !manageAll) {
      setFormError("Only a Global Admin can manage a Global variable.");
      return;
    }
    if (draft.teamId !== null && !manageAll && !manageableTeams.some((team) => team.id === draft.teamId)) {
      setFormError("You can only manage variables for your own teams.");
      return;
    }
    const body = editing
      ? variablePatchBody(editing, draft, draft.teamId)
      : variableCreateBody(draft, draft.teamId);
    setSaving(true);
    setFormError(null);
    try {
      const response = await apiFetch(
        editing ? `/variables/${editing.id}` : "/variables",
        {
          method: editing ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setFormError(variableError(payload, response.status));
        return;
      }
      const savedKey =
        payload && typeof payload === "object" && "key" in payload && typeof payload.key === "string"
          ? payload.key
          : draft.key;
      message.success(editing ? `Variable ${savedKey} updated` : `Variable ${savedKey} created`);
      setEditor(null);
      await loadVariables();
    } catch (cause: unknown) {
      setFormError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const response = await apiFetch(`/variables/${deleteTarget.id}`, { method: "DELETE" });
      if (response.status !== 204 && !response.ok) {
        const body: unknown = await response.json().catch(() => null);
        setDeleteError(variableError(body, response.status));
        return;
      }
      message.success(`Variable ${deleteTarget.key} deleted`);
      closeDelete();
      await loadVariables();
    } catch (cause: unknown) {
      setDeleteError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setDeleting(false);
    }
  }

  const editing = editor?.mode === "edit" ? editor.row : null;

  const teamOptions = useMemo(() => {
    const options: Array<{ value: number; label: string }> = [];
    if (manageAll) options.push({ value: 0, label: "Global (all editors)" });
    const allowedTeams = manageAll
      ? teams
      : teams.filter((team) => team.is_team_admin || team.id === draft.teamId);
    for (const team of allowedTeams) options.push({ value: team.id, label: team.name });
    if (
      draft.teamId !== null &&
      !options.some((option) => option.value === draft.teamId)
    ) {
      const name =
        filterTeams.find((team) => team.id === draft.teamId)?.name ?? `Team #${draft.teamId}`;
      options.push({ value: draft.teamId, label: name });
    }
    return options;
  }, [draft.teamId, filterTeams, manageAll, teams]);

  const columns: TableColumnsType<VariableRow> = [
    {
      title: "Key",
      dataIndex: "key",
      render: (_value: string, row) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-mono text-[13px] font-medium text-foreground">{row.key}</span>
          <span className="max-w-[26rem] truncate text-xs text-fg-muted">
            {row.description || "No description"}
          </span>
        </div>
      ),
    },
    {
      title: "Value",
      key: "value",
      render: (_value: unknown, row) => {
        const shown = variableDisplayValue(row);
        return (
          <span
            className={
              row.is_secret
                ? "font-mono text-sm tracking-wider text-fg-secondary"
                : "font-mono text-[13px] break-all text-foreground"
            }
            title={row.is_secret ? "Secret value is hidden" : shown || undefined}
          >
            {shown || "—"}
          </span>
        );
      },
    },
    {
      title: "Scope",
      key: "scope",
      width: 160,
      render: (_value: unknown, row) => (
        <Tag color={row.team_id === null ? "default" : "blue"}>
          {variableScopeLabel(row)}
        </Tag>
      ),
    },
    {
      title: "Type",
      key: "type",
      width: 100,
      render: (_value: unknown, row) =>
        row.is_secret ? <Tag color="gold">Secret</Tag> : <Tag>Plain</Tag>,
    },
    {
      title: "Actions",
      key: "actions",
      width: 72,
      align: "right",
      className: "px-3",
      render: (_value: unknown, row) =>
        canWriteVariable(me, row) ? (
          <RowActionsMenu
            label={`Actions for ${row.key}`}
            items={[
              { key: "edit", label: "Edit", onSelect: () => openEdit(row) },
              {
                key: "delete",
                label: "Delete",
                danger: true,
                onSelect: () => openDelete(row),
              },
            ]}
          />
        ) : null,
    },
  ];

  const emptyState = (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        <EmptyHint
          title={
            error
              ? "Variables could not be loaded"
              : rows.length === 0
                ? "No variables yet"
                : "No variables match these filters"
          }
          hint={
            error
              ? "Use Retry above to load them again."
              : rows.length === 0
                ? canCreate
                  ? "Create a Global or team-scoped value, then reference it as {{ var.KEY }} or taskops.variable(\"KEY\")."
                  : "A Global Admin or Team Admin can add variables for your teams."
                : "Clear or adjust the filters to see every variable."
          }
          action={
            !error && rows.length > 0 && filtersActive ? (
              <Button size="small" onClick={resetFilters}>
                Clear filters
              </Button>
            ) : undefined
          }
        />
      }
    />
  );

  if (!ready) return null;
  if (!allowed) return <Forbidden />;

  return (
    <>
      <PageHeader
        title="Variables"
        extra={
          <Button icon={<RefreshCw />} onClick={() => void loadVariables()}>
            Refresh
          </Button>
        }
      />
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="Could not load variables"
          description={error}
          action={
            <Button size="small" onClick={() => void loadVariables()}>
              Retry
            </Button>
          }
        />
      ) : null}
      <div
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <div className="p-3 pb-0">
          <FacetedFilterBar
            testId="variables-filter-bar"
            fields={fields}
            search={{
              value: query,
              onChange: (value) => {
                setQuery(value);
                setPage(1);
              },
              label: "Search variables",
              placeholder: "Search variables",
            }}
            shown={filtered.length}
            total={rows.length}
            onReset={resetFilters}
            resetDisabled={!filtersActive}
            actions={
              canCreate ? (
                <Button type="primary" icon={<Plus />} onClick={openCreate}>
                  New variable
                </Button>
              ) : undefined
            }
          />
        </div>
        <div className="hidden sm:block">
          <Table<VariableRow>
            size="middle"
            rowKey="id"
            columns={columns}
            dataSource={visible}
            loading={loading}
            pagination={false}
            locale={{ emptyText: emptyState }}
          />
        </div>
        <div
          data-testid="variables-mobile-list"
          className="divide-y divide-border sm:hidden"
        >
          {loading && visible.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-fg-muted">Loading variables…</p>
          ) : visible.length === 0 ? (
            <div className="px-3 py-2">{emptyState}</div>
          ) : (
            visible.map((row) => {
              const shown = variableDisplayValue(row);
              return (
                <article
                  key={row.id}
                  data-testid={`variable-card-${row.key}`}
                  className="space-y-2 p-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 break-all font-mono text-sm font-medium text-foreground">
                        {row.key}
                      </span>
                      <Tag color={row.team_id === null ? "default" : "blue"}>
                        {variableScopeLabel(row)}
                      </Tag>
                      {row.is_secret ? <Tag color="gold">Secret</Tag> : <Tag>Plain</Tag>}
                    </div>
                    <p className="mt-0.5 break-words text-xs text-fg-muted">
                      {row.description || "No description"}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <span className="block text-[10px] font-medium tracking-wide text-fg-muted">
                      Value
                    </span>
                    <span
                      className={
                        row.is_secret
                          ? "break-all font-mono text-sm tracking-wider text-fg-secondary"
                          : "break-all font-mono text-[13px] text-foreground"
                      }
                      title={row.is_secret ? "Secret value is hidden" : shown || undefined}
                    >
                      {shown || "—"}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 pt-0.5">
                    {canWriteVariable(me, row) ? (
                      <>
                        <Button
                          type="link"
                          size="small"
                          style={{ paddingInline: 0 }}
                          onClick={() => openEdit(row)}
                        >
                          Edit
                        </Button>
                        <Button
                          type="link"
                          danger
                          size="small"
                          style={{ paddingInline: 0 }}
                          onClick={() => openDelete(row)}
                        >
                          Delete
                        </Button>
                      </>
                    ) : (
                      <span className="text-xs text-fg-muted">Read only</span>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>
        <ListPager
          page={safePage}
          total={filtered.length}
          disabled={false}
          onChange={setPage}
        />
      </div>

      <Dialog
        open={editor !== null}
        onOpenChange={(next) => {
          if (!next) closeEditor();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? "Edit variable" : "New variable"}</DialogTitle>
            <DialogDescription>
              {editing
                ? "Update the scope, description, secret mode, or value. Leave a secret value blank to keep the stored value."
                : "Store a value once and reuse it from any task. Secrets are encrypted before insert and masked in logs."}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            {formError ? (
              <Alert type="error" showIcon title="Could not save variable" description={formError} />
            ) : null}
            <VariableField label="Key" htmlFor="variable-key">
              <Input
                id="variable-key"
                autoFocus
                maxLength={128}
                disabled={editing !== null}
                placeholder="REPORT_ROOT"
                value={draft.key}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, key: event.target.value }))
                }
              />
              <FieldHint>
                Letters, digits, and underscores only. Reference it as {"{{ var.REPORT_ROOT }}"} or
                taskops.variable(&quot;REPORT_ROOT&quot;). The key cannot be changed after creation.
              </FieldHint>
            </VariableField>
            <VariableField
              label={draft.isSecret ? "Value (secret)" : "Value"}
              htmlFor="variable-value"
            >
              {draft.isSecret ? (
                <Input.Password
                  id="variable-value"
                  autoComplete="new-password"
                  placeholder={
                    editing ? "Leave blank to keep the stored secret" : "Enter the secret value"
                  }
                  value={draft.value}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, value: event.target.value }))
                  }
                />
              ) : (
                <Input.TextArea
                  id="variable-value"
                  autoSize={{ minRows: 2, maxRows: 6 }}
                  placeholder="Enter the plain value"
                  value={draft.value}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, value: event.target.value }))
                  }
                />
              )}
            </VariableField>
            <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
              <div className="min-w-0">
                <label
                  htmlFor="variable-secret"
                  className="text-sm font-medium text-foreground"
                >
                  Secret value
                </label>
                <p className="text-xs leading-5 text-fg-muted">
                  Encrypted with Fernet, never returned in plaintext, and masked as *** in logs and
                  rendered previews.
                </p>
              </div>
              <Switch
                id="variable-secret"
                aria-label="Secret value"
                checked={draft.isSecret}
                onChange={(checked) =>
                  setDraft((current) => ({ ...current, isSecret: checked }))
                }
              />
            </div>
            <VariableField label="Team scope">
              <Select<number>
                aria-label="Team scope"
                style={{ width: "100%" }}
                value={draft.teamId ?? 0}
                options={teamOptions}
                onChange={(next) =>
                  setDraft((current) => ({
                    ...current,
                    teamId: typeof next === "number" && next > 0 ? next : null,
                  }))
                }
              />
              <FieldHint>
                {manageAll
                  ? "Global values are visible to every run. Team-scoped values are visible only when a run's identity belongs to that team."
                  : "Team admins manage variables for their own teams only. Global variables are managed by a Global Admin."}
              </FieldHint>
            </VariableField>
            <VariableField label="Description" htmlFor="variable-description">
              <Input.TextArea
                id="variable-description"
                autoSize={{ minRows: 2, maxRows: 5 }}
                maxLength={4096}
                placeholder="What this value is for"
                value={draft.description}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, description: event.target.value }))
                }
              />
            </VariableField>
          </DialogBody>
          <DialogFooter>
            <Button onClick={closeEditor} disabled={saving}>
              Cancel
            </Button>
            <Button type="primary" loading={saving} onClick={() => void submitEditor()}>
              {editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next && !deleting) closeDelete();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete variable “{deleteTarget?.key}”?</DialogTitle>
            <DialogDescription>
              Removes the {deleteTarget ? variableScopeLabel(deleteTarget) : "Global"} value
              immediately. Tasks that still reference it fail with variable missing until another
              value is created. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            {deleteRefsLoading ? (
              <p data-testid="variable-refs-loading" className="text-xs text-fg-muted">
                Checking task references…
              </p>
            ) : deleteRefsFailed ? (
              <Alert
                type="warning"
                showIcon
                title="Could not check task references"
                description="You can still delete this variable if you are sure it is unused."
              />
            ) : deleteRefs && (deleteRefs.tasks.length > 0 || deleteRefs.hidden_count > 0) ? (
              <div data-testid="variable-refs-warning">
                <Alert
                  type="warning"
                  showIcon
                  title={
                    (() => {
                      const total = deleteRefs.tasks.length + deleteRefs.hidden_count;
                      return `Referenced by ${total} ${total === 1 ? "task" : "tasks"}`;
                    })()
                  }
                  description={
                    <div className="flex flex-col gap-1.5 text-xs">
                      {deleteRefs.tasks.length > 0 ? (
                        <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-4">
                          {deleteRefs.tasks.map((task) => (
                            <li key={task.id} className="break-words">
                              {task.name}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {deleteRefs.hidden_count > 0 ? (
                        <p className="text-fg-secondary">
                          {deleteRefs.tasks.length > 0 ? "Also referenced by " : "Referenced by "}
                          {deleteRefs.hidden_count}{" "}
                          {deleteRefs.hidden_count === 1 ? "other task" : "other tasks"} you cannot
                          view.
                        </p>
                      ) : null}
                    </div>
                  }
                />
              </div>
            ) : deleteRefs ? (
              <p data-testid="variable-refs-empty" className="text-xs text-fg-muted">
                No tasks currently reference this variable.
              </p>
            ) : null}
            {deleteError ? (
              <Alert type="error" showIcon title="Could not delete variable" description={deleteError} />
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button onClick={closeDelete} disabled={deleting}>
              Cancel
            </Button>
            <Button danger loading={deleting} onClick={() => void confirmDelete()}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function VariableField({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {htmlFor ? (
        <label
          htmlFor={htmlFor}
          style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}
        >
          {label}
        </label>
      ) : (
        <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{label}</span>
      )}
      {children}
    </div>
  );
}

function FieldHint({ children }: { children: ReactNode }) {
  return (
    <span style={{ fontSize: 12, lineHeight: "20px", color: "var(--fg-muted)" }}>{children}</span>
  );
}
