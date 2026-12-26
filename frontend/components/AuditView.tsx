"use client";

import { Check, ChevronDown, ChevronRight, Copy, RefreshCw, Search } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { useSession } from "@/components/SessionGate";
import {
  Alert,
  App,
  Button,
  Empty,
  Input,
  Select,
  Table,
  Typography,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { lastPage, pagePath, parsePage } from "@/lib/pagination";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import { MACAU_ZONE, formatInMacau, macauWallToIso } from "@/lib/runDisplay";
import { isGlobalAdmin } from "@/lib/session";

type AuditRow = {
  id: number;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  detail: unknown;
  created_at: string | null;
};

type CachedAuditPage = { items: AuditRow[]; total: number };

function auditCacheKey(actor: string, action: string, q: string, page: number): string {
  const params = new URLSearchParams();
  if (actor) params.set("actor", actor);
  if (action) params.set("action", action);
  if (q.trim()) params.set("q", q.trim());
  const query = params.toString();
  return `audits:p=${page}&${query}`;
}

export function AuditView({
  embedded = false,
  active = true,
}: {
  embedded?: boolean;
  active?: boolean;
} = {}) {
  const { message, modal } = App.useApp();
  const { me } = useSession();
  const isAdmin = isGlobalAdmin(me);
  const [page, setPage] = useState(1);
  const [actorFilter, setActorFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [appliedKeyword, setAppliedKeyword] = useState("");
  const initialCacheKey = auditCacheKey(actorFilter, actionFilter, appliedKeyword, page);
  const [rows, setRows] = useState<AuditRow[]>(
    () => getQueryCache<CachedAuditPage>(initialCacheKey)?.items ?? [],
  );
  const [total, setTotal] = useState(
    () => getQueryCache<CachedAuditPage>(initialCacheKey)?.total ?? 0,
  );
  const [loading, setLoading] = useState(
    () => getQueryCache<CachedAuditPage>(initialCacheKey) === undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [before, setBefore] = useState("");
  const [purging, setPurging] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [copied, setCopied] = useState<number | null>(null);
  const requestSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const epoch = getQueryCacheEpoch();
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    const cacheKey = auditCacheKey(actorFilter, actionFilter, appliedKeyword, page);
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (actorFilter) params.set("actor", actorFilter);
      if (actionFilter) params.set("action", actionFilter);
      if (appliedKeyword.trim()) params.set("q", appliedKeyword.trim());
      const query = params.toString();
      const response = await apiFetch(pagePath(`/audits${query ? `?${query}` : ""}`, page), {
        signal: controller.signal,
      });
      const body: unknown = await response.json().catch(() => null);
      if (seq !== requestSeq.current) return;
      if (!response.ok) {
        invalidateQueryCacheForStatus(cacheKey, response.status);
        setRows([]);
        setTotal(0);
        setError(explain(body, response.status));
        return;
      }
      const parsed = parsePage(body, readAudit);
      if (!parsed) {
        setRows([]);
        setTotal(0);
        setError("Audit list has an unexpected format");
        return;
      }
      const target = lastPage(parsed.meta.total, parsed.meta.limit);
      if (page > target) {
        setPage(target);
        return;
      }
      setQueryCache(cacheKey, { items: parsed.items, total: parsed.meta.total }, { epoch });
      setRows(parsed.items);
      setTotal(parsed.meta.total);
    } catch (cause: unknown) {
      if (seq !== requestSeq.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setRows([]);
      setTotal(0);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [actionFilter, actorFilter, appliedKeyword, page]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const wasActiveRef = useRef(active);
  useEffect(() => {
    if (active && !wasActiveRef.current) {
      void load();
    }
    wasActiveRef.current = active;
  }, [active, load]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPage(1);
      setAppliedKeyword(keyword);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  const actors = useMemo(
    () =>
      Array.from(new Set([...rows.map((row) => row.actor), actorFilter].filter(Boolean))).sort(
        (left, right) => left.localeCompare(right),
      ),
    [actorFilter, rows],
  );
  const actions = useMemo(
    () =>
      Array.from(new Set([...rows.map((row) => row.action), actionFilter].filter(Boolean))).sort(
        (left, right) => left.localeCompare(right),
      ),
    [actionFilter, rows],
  );

  const filtersActive = Boolean(actorFilter || actionFilter || keyword.trim());

  async function removeRow(id: number) {
    const response = await apiFetch(`/audits/${id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 204) {
      const body: unknown = await response.json().catch(() => null);
      message.error(explain(body, response.status));
      return;
    }
    message.success("Audit entry deleted");
    await load();
  }

  async function purgeBefore() {
    const cutoff = macauWallToIso(before);
    if (!cutoff) {
      message.error(before.trim() ? "Use YYYY-MM-DD HH:mm" : "Choose a cutoff time");
      return;
    }
    setPurging(true);
    try {
      const response = await apiFetch("/audits/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ before: cutoff }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const deleted =
        body && typeof body === "object" && "deleted" in body && typeof body.deleted === "number"
          ? body.deleted
          : 0;
      message.success(deleted === 0 ? "No earlier audit entries" : `Purged ${deleted} audit entries`);
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setPurging(false);
    }
  }

  function confirmPurge() {
    if (!macauWallToIso(before)) {
      message.error(before.trim() ? "Use YYYY-MM-DD HH:mm" : "Choose a cutoff time");
      return;
    }
    modal.confirm({
      title: "Permanently purge audit entries?",
      content: (
        <div className="flex flex-col gap-2">
          <span>
            Every audit record before <strong>{before}</strong> ({MACAU_ZONE}) will be deleted.
          </span>
          <span>This cannot be undone. The purge cannot be interrupted or restored, and business writes stay append-only.</span>
        </div>
      ),
      okText: "Purge permanently",
      cancelText: "Cancel",
      okButtonProps: { danger: true },
      onOk: () => purgeBefore(),
    });
  }

  async function copyDetail(row: AuditRow) {
    const ok = await copyText(prettyDetail(row.detail));
    if (!ok) {
      message.error("Copy failed");
      return;
    }
    setCopied(row.id);
    window.setTimeout(() => setCopied((current) => (current === row.id ? null : current)), 1600);
  }

  const columns: TableColumnsType<AuditRow> = [
    {
      title: "Time",
      dataIndex: "created_at",
      width: 220,
      render: (value: string | null) => <span className="text-xs tabular-nums">{formatInMacau(value)}</span>,
    },
    { title: "Actor", dataIndex: "actor", width: 130 },
    {
      title: "Action",
      dataIndex: "action",
      width: 170,
      render: (action: string) => actionLabel(action),
    },
    {
      title: "Resource",
      key: "resource",
      width: 170,
      render: (_value: unknown, row) => resourceCell(row),
    },
    {
      title: "Detail",
      dataIndex: "detail",
      render: (_value: unknown, row) => (
        <DetailCell
          row={row}
          open={expanded[row.id] === true}
          copied={copied === row.id}
          onToggle={() => setExpanded((current) => ({ ...current, [row.id]: !current[row.id] }))}
          onCopy={() => void copyDetail(row)}
        />
      ),
    },
    ...(isAdmin
      ? [
          {
            title: "",
            key: "actions",
            width: 80,
            render: (_value: unknown, row: AuditRow) => (
              <Button
                type="link"
                danger
                size="small"
                className="px-0"
                onClick={() =>
                  modal.confirm({
                    title: "Delete this audit entry?",
                    content: "This cannot be undone. Business writes remain append-only.",
                    okText: "Delete",
                    cancelText: "Cancel",
                    okButtonProps: { danger: true },
                    onOk: () => removeRow(row.id),
                  })
                }
              >
                Delete
              </Button>
            ),
          } satisfies TableColumnsType<AuditRow>[number],
        ]
      : []),
  ];

  return (
    <>
      {embedded ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Typography.Paragraph type="secondary" className="m-0 text-xs">
            Newest first. Business writes stay append-only. Admins can delete one entry or purge earlier ones.
          </Typography.Paragraph>
          <Button icon={<RefreshCw />} onClick={() => void load()}>
            Refresh
          </Button>
        </div>
      ) : (
        <PageHeader
          title="Audit"
          description={
            isAdmin
              ? "Newest first. Business writes stay append-only. Admins can delete one entry or purge earlier ones."
              : "Newest first. Business writes stay append-only. This role cannot delete entries."
          }
          extra={
            <Button icon={<RefreshCw />} onClick={() => void load()}>
              Refresh
            </Button>
          }
        />
      )}

      <div className="mb-3 flex flex-wrap items-end gap-3 rounded-lg border border-border bg-surface p-3">
        <label className="flex min-w-40 flex-1 flex-col gap-1">
          <span className="text-xs text-fg-muted">Actor</span>
          <Select
            aria-label="Filter by actor"
            value={actorFilter}
            onChange={(value) => {
              setActorFilter(String(value ?? ""));
              setPage(1);
            }}
            options={[{ value: "", label: "All actors" }, ...actors.map((actor) => ({ value: actor, label: actor }))]}
          />
        </label>
        <label className="flex min-w-40 flex-1 flex-col gap-1">
          <span className="text-xs text-fg-muted">Action</span>
          <Select
            aria-label="Filter by action"
            value={actionFilter}
            onChange={(value) => {
              setActionFilter(String(value ?? ""));
              setPage(1);
            }}
            options={[
              { value: "", label: "All actions" },
              ...actions.map((action) => ({ value: action, label: actionLabel(action) })),
            ]}
          />
        </label>
        <label className="flex min-w-56 flex-[1.4] flex-col gap-1">
          <span className="text-xs text-fg-muted">Keyword</span>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fg-muted" />
            <Input
              aria-label="Search audit entries"
              className="pl-9"
              placeholder="Search actor, action, resource, or detail"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
          </div>
        </label>
        <Button
          onClick={() => {
            setActorFilter("");
            setActionFilter("");
            setKeyword("");
          }}
          disabled={!filtersActive}
        >
          Clear filters
        </Button>
        <span className="w-full text-xs text-fg-muted">
          {total} matching {isAdmin ? "audit entries" : "entries you wrote"}; filters and totals come from the server.
        </span>
      </div>

      {error ? (
        <Alert
          type="error"
          showIcon
          className="mb-4"
          title="Could not load the audit list"
          description={error}
          action={
            <Button size="small" onClick={() => void load()}>
              Retry
            </Button>
          }
        />
      ) : null}

      <div className="overflow-hidden rounded-lg border border-border bg-surface">
        <Table<AuditRow>
          size="middle"
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                description={
                  filtersActive ? (
                    <EmptyHint
                      title="No audit entries match these filters"
                      hint="Clear the filters to see the loaded page again."
                    />
                  ) : (
                    <EmptyHint
                      title={error ? "Audit entries could not be loaded" : "No audit entries yet"}
                      hint={
                        error
                          ? "Use Retry above to load the list again."
                          : "Triggers, runs, and setting changes append entries here."
                      }
                    />
                  )
                }
              />
            ),
          }}
        />
        <ListPager page={page} total={total} disabled={loading} onChange={setPage} />
      </div>

      {isAdmin ? (
        <section className="mt-6 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <Typography.Title level={5} className="m-0 text-base text-destructive">
                Danger zone: purge history
              </Typography.Title>
              <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-xs">
                Removes audit rows older than the cutoff. It does not touch runs, tasks, or their logs.
              </Typography.Paragraph>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-xs text-fg-muted">Purge entries before</span>
                <Input
                  value={before}
                  placeholder="YYYY-MM-DD HH:mm"
                  maxLength={16}
                  onChange={(event) => setBefore(event.target.value)}
                  style={{ width: 180 }}
                  aria-label="Cutoff time"
                />
              </label>
              <span className="pb-2 text-xs text-fg-secondary">{MACAU_ZONE}</span>
              <Button danger loading={purging} onClick={confirmPurge}>
                Purge audit entries
              </Button>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}

function DetailCell({
  row,
  open,
  copied,
  onToggle,
  onCopy,
}: {
  row: AuditRow;
  open: boolean;
  copied: boolean;
  onToggle: () => void;
  onCopy: () => void;
}) {
  const hasDetail = row.detail !== null && row.detail !== undefined;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          aria-label={open ? "Collapse detail" : "Expand detail"}
          aria-expanded={open}
          className="inline-flex min-w-0 items-center gap-1 text-left text-xs text-fg-secondary hover:text-foreground"
          onClick={onToggle}
          disabled={!hasDetail}
        >
          {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
          <span className="max-w-[24rem] truncate font-mono">{formatDetail(row.detail)}</span>
        </button>
        {hasDetail ? (
          <Button
            type="link"
            size="small"
            className="h-6 shrink-0 px-0"
            aria-label="Copy detail"
            onClick={onCopy}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        ) : null}
      </div>
      {open && hasDetail ? (
        <pre className="max-h-72 max-w-[42rem] overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-[11px] leading-5 whitespace-pre-wrap">
          {prettyDetail(row.detail)}
        </pre>
      ) : null}
    </div>
  );
}

function readAudit(item: unknown): AuditRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.actor !== "string" ||
    typeof row.action !== "string" ||
    typeof row.resource_type !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    actor: row.actor,
    action: row.action,
    resource_type: row.resource_type,
    resource_id: typeof row.resource_id === "string" ? row.resource_id : null,
    detail: "detail" in row ? row.detail : null,
    created_at: typeof row.created_at === "string" ? row.created_at : null,
  };
}

export const ACTION_LABEL: Record<string, string> = {
  trigger: "Trigger",
  trigger_rejected: "Trigger rejected",
  schedule_updated: "Schedule updated",
  clear: "Clear",
  clear_rejected: "Clear rejected",
  execute: "Execute",
  stale_requeue: "Stale requeue",
  stale_failed: "Stale failed",
  retention_sweep: "Retention sweep",
  mark_success: "Mark success",
  debug_prune: "Debug prune",
  version_activated: "Version activated",
  audit_purged: "Audit purged",
  task_deleted: "Task deleted",
  task_acl_updated: "Task ACL updated",
  folder_created: "Folder created",
  folder_updated: "Folder updated",
  folder_deleted: "Folder deleted",
  folder_acl_updated: "Folder ACL updated",
  team_created: "Team created",
  team_updated: "Team updated",
  team_deleted: "Team deleted",
  team_member_added: "Team member added",
  team_member_updated: "Team member updated",
  team_member_removed: "Team member removed",
  role_created: "Role created",
  role_updated: "Role updated",
  role_deleted: "Role deleted",
  user_enabled: "User enabled",
  user_disabled: "User disabled",
  password_changed: "Password changed",
  local_user_created: "Local user created",
  local_user_updated: "Local user updated",
  local_user_deleted: "Local user deleted",
  examples_visibility_changed: "Examples visibility changed",
  api_docs_visibility_changed: "API docs visibility changed",
  api_docs_visibility_reset: "API docs visibility reset",
  connection_created: "Connection created",
  connection_updated: "Connection updated",
  connection_deleted: "Connection deleted",
  service_account_created: "API client created",
  service_account_updated: "API client updated",
  service_account_secret_created: "API client secret created",
  service_account_secret_revoked: "API client secret revoked",
  service_account_deleted: "API client deleted",
  login_whitelist_added: "LDAP allowlist added",
  login_whitelist_removed: "LDAP allowlist removed",
  variable_created: "Variable created",
  variable_updated: "Variable updated",
  variable_deleted: "Variable deleted",
  task_created: "Task created",
  task_imported: "Task imported",
  task_cloned: "Task cloned",
  version_published: "Version published",
  version_archived: "Version archived",
  plugins_reloaded: "Plugins reloaded",
  run_cancelled: "Run cancelled",
  run_completed: "Run completed",
  failure_alerts_updated: "Failure alerts updated",
  alert_sent: "Alert sent",
  alert_failed: "Alert failed",
  sla_alert_sent: "SLA alert sent",
  sla_alert_failed: "SLA alert failed",
  scheduler_paused: "Scheduler paused",
  scheduler_resumed: "Scheduler resumed",
  brand_icon_updated: "Brand icon updated",
  brand_icon_reset: "Brand icon reset",
  task_disabled: "Task disabled",
  task_enabled: "Task enabled",
};

export function actionLabel(action: string): string {
  const known = ACTION_LABEL[action];
  if (known) return known;
  const words = action.split("_").filter(Boolean);
  if (words.length === 0) return action;
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (lower === "api") return "API";
      return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}

function resourceLabel(type: string): string {
  switch (type) {
    case "run":
      return "Run";
    case "dag":
      return "Task";
    case "audit":
      return "Audit";
    default:
      return type;
  }
}

function resourceCell(row: AuditRow) {
  const label = resourceLabel(row.resource_type);
  if (!row.resource_id) return label;
  const text = `${label} ${row.resource_id}`;
  const href = resourceHref(row.resource_type, row.resource_id);
  if (!href) return text;
  return (
    <Link href={href} className="text-primary hover:underline">
      {text}
    </Link>
  );
}

function resourceHref(type: string, id: string): string | null {
  if (!/^\d+$/.test(id)) return null;
  switch (type) {
    case "run":
      return `/runs/${id}`;
    case "dag":
      return `/tasks/${id}`;
    case "audit":
      return null;
    default:
      return null;
  }
}

function formatDetail(detail: unknown): string {
  if (detail == null) return "—";
  if (typeof detail === "string") return detail.replace(/\s+/g, " ").trim() || "—";
  try {
    const text = JSON.stringify(detail);
    if (!text) return "—";
    return text.length > 180 ? `${text.slice(0, 177)}…` : text;
  } catch {
    return "—";
  }
}

function prettyDetail(detail: unknown): string {
  if (detail == null) return "";
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `Request failed (${status})`;
}
