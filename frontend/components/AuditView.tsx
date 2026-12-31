"use client";

import { Check, ChevronDown, ChevronRight, Copy, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AdminTabLayout } from "@/components/admin/AdminTabLayout";
import { EmptyHint } from "@/components/EmptyHint";
import { ListPager } from "@/components/ListPager";
import { PageHeader } from "@/components/PageHeader";
import { TimeRangeField } from "@/components/RunFilterControls";
import { useSession } from "@/components/SessionGate";
import {
  Alert,
  App,
  Button,
  Empty,
  Input,
  RowActionsMenu,
  Table,
  Typography,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import {
  FacetedFilterBar,
  optionCounts,
  type FacetField,
  type FacetOption,
} from "@/components/ui/FacetedFilterBar";
import { apiFetch } from "@/lib/api";
import {
  AUDIT_TIME_RANGE_OPTIONS,
  DEFAULT_AUDIT_TIME_RANGE,
  auditRangeError,
  auditTimeWindow,
  defaultAuditTimeSelection,
  useAuditTimeSelection,
  type AuditTimeRange,
  type AuditTimeSelection,
} from "@/lib/auditFilters";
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

type AuditFacetBucket = { value: string; count: number };
type AuditFacets = {
  actors: AuditFacetBucket[];
  actions: AuditFacetBucket[];
  resource_types: AuditFacetBucket[];
};

const EMPTY_FACETS: AuditFacets = { actors: [], actions: [], resource_types: [] };

type AuditFilterState = {
  actors: string[];
  actions: string[];
  resourceTypes: string[];
  range: AuditTimeRange;
  from: string;
  to: string;
  q: string;
};

function auditQueryParams(filters: AuditFilterState, now: number): URLSearchParams {
  const params = new URLSearchParams();
  for (const actor of filters.actors) params.append("actor", actor);
  for (const action of filters.actions) params.append("action", action);
  for (const type of filters.resourceTypes) params.append("resource_type", type);
  const { from, to } = auditTimeWindow(filters, now);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (filters.q.trim()) params.set("q", filters.q.trim());
  return params;
}

/**
 * Facet counts follow the same bounded window as the audit list. Invalid
 * custom ranges return null so the caller never issues a request the backend
 * would reject.
 */
export function auditFacetsPath(
  selection: Pick<AuditTimeSelection, "range" | "from" | "to">,
  now: number,
): string | null {
  if (auditRangeError(selection)) return null;
  const { from, to } = auditTimeWindow(selection, now);
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const query = params.toString();
  return `/audits/facets${query ? `?${query}` : ""}`;
}

function auditCacheKey(filters: AuditFilterState, page: number): string {
  const stable = new URLSearchParams();
  for (const actor of filters.actors) stable.append("actor", actor);
  for (const action of filters.actions) stable.append("action", action);
  for (const type of filters.resourceTypes) stable.append("resource_type", type);
  if (filters.q.trim()) stable.set("q", filters.q.trim());
  if (filters.range === "custom") {
    stable.set("from", filters.from);
    stable.set("to", filters.to);
  } else {
    stable.set("range", filters.range);
  }
  return `audits:p=${page}&${stable.toString()}`;
}

function readAuditFacets(body: unknown): AuditFacets | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const readBucket = (value: unknown): AuditFacetBucket[] | null => {
    if (!Array.isArray(value)) return null;
    const rows: AuditFacetBucket[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object") return null;
      const row = item as Record<string, unknown>;
      if (typeof row.value !== "string" || typeof row.count !== "number") return null;
      rows.push({ value: row.value, count: row.count });
    }
    return rows;
  };
  const actors = readBucket(record.actors);
  const actions = readBucket(record.actions);
  const resourceTypes = readBucket(record.resource_types);
  if (!actors || !actions || !resourceTypes) return null;
  return { actors, actions, resource_types: resourceTypes };
}

function withSelectedOptions(
  buckets: AuditFacetBucket[],
  selected: string[],
  labelOf: (value: string) => string,
): FacetOption[] {
  const options: FacetOption[] = buckets.map((bucket) => ({
    value: bucket.value,
    label: labelOf(bucket.value),
    count: bucket.count,
  }));
  for (const value of selected) {
    if (!options.some((option) => option.value === value)) {
      options.push({ value, label: labelOf(value) });
    }
  }
  return options;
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
  const [actorFilters, setActorFilters] = useState<string[]>([]);
  const [actionFilters, setActionFilters] = useState<string[]>([]);
  const [resourceFilters, setResourceFilters] = useState<string[]>([]);
  const [timeSelection, setTimeSelection] = useAuditTimeSelection();
  const { range, from: dateFrom, to: dateTo } = timeSelection;
  const rangeError = auditRangeError(timeSelection);
  const [keyword, setKeyword] = useState("");
  const [appliedKeyword, setAppliedKeyword] = useState("");
  const [facets, setFacets] = useState<AuditFacets>(EMPTY_FACETS);
  const [baselineTotal, setBaselineTotal] = useState<number | null>(null);
  const appliedFilters: AuditFilterState = {
    actors: actorFilters,
    actions: actionFilters,
    resourceTypes: resourceFilters,
    range,
    from: dateFrom,
    to: dateTo,
    q: appliedKeyword,
  };
  const initialCacheKey = auditCacheKey(appliedFilters, page);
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
  const facetRequestSeq = useRef(0);
  const facetAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const epoch = getQueryCacheEpoch();
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    const current: AuditFilterState = {
      actors: actorFilters,
      actions: actionFilters,
      resourceTypes: resourceFilters,
      range,
      from: dateFrom,
      to: dateTo,
      q: appliedKeyword,
    };
    const cacheKey = auditCacheKey(current, page);
    if (rangeError) {
      setRows([]);
      setTotal(0);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const query = auditQueryParams(current, Date.now()).toString();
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
      const unfiltered = !(
        actorFilters.length ||
        actionFilters.length ||
        resourceFilters.length ||
        range !== DEFAULT_AUDIT_TIME_RANGE ||
        appliedKeyword.trim()
      );
      if (unfiltered) setBaselineTotal(parsed.meta.total);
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
  }, [
    actionFilters,
    actorFilters,
    appliedKeyword,
    dateFrom,
    dateTo,
    page,
    range,
    rangeError,
    resourceFilters,
  ]);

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

  const loadFacets = useCallback(async () => {
    if (!isAdmin) return;
    facetAbortRef.current?.abort();
    const controller = new AbortController();
    facetAbortRef.current = controller;
    const seq = facetRequestSeq.current + 1;
    facetRequestSeq.current = seq;
    const path = auditFacetsPath({ range, from: dateFrom, to: dateTo }, Date.now());
    if (!path) {
      setFacets(EMPTY_FACETS);
      return;
    }
    try {
      const response = await apiFetch(path, { signal: controller.signal });
      if (seq !== facetRequestSeq.current) return;
      if (!response.ok) return;
      const body: unknown = await response.json().catch(() => null);
      if (seq !== facetRequestSeq.current) return;
      const parsed = readAuditFacets(body);
      if (parsed) setFacets(parsed);
    } catch (cause: unknown) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      // The filter options fall back to values already loaded on the page.
    }
  }, [dateFrom, dateTo, isAdmin, range]);

  useEffect(() => {
    if (!isAdmin) return;
    const timer = window.setTimeout(() => void loadFacets(), 0);
    return () => window.clearTimeout(timer);
  }, [isAdmin, loadFacets]);

  useEffect(() => {
    return () => facetAbortRef.current?.abort();
  }, []);

  const rowCounts = useMemo(
    () => ({
      actors: optionCounts(rows, (row) => row.actor),
      actions: optionCounts(rows, (row) => row.action),
      resourceTypes: optionCounts(rows, (row) => row.resource_type),
    }),
    [rows],
  );

  const localBuckets = useCallback(
    (counts: Map<string, number>): AuditFacetBucket[] =>
      Array.from(counts.entries())
        .map(([value, count]) => ({ value, count }))
        .sort((left, right) => left.value.localeCompare(right.value)),
    [],
  );

  const actorOptions = useMemo(
    () =>
      withSelectedOptions(
        isAdmin ? facets.actors : localBuckets(rowCounts.actors),
        actorFilters,
        (value) => value,
      ),
    [actorFilters, facets.actors, isAdmin, localBuckets, rowCounts.actors],
  );
  const actionOptions = useMemo(
    () =>
      withSelectedOptions(
        isAdmin ? facets.actions : localBuckets(rowCounts.actions),
        actionFilters,
        actionLabel,
      ),
    [actionFilters, facets.actions, isAdmin, localBuckets, rowCounts.actions],
  );
  const resourceTypeOptions = useMemo(
    () =>
      withSelectedOptions(
        isAdmin ? facets.resource_types : localBuckets(rowCounts.resourceTypes),
        resourceFilters,
        resourceLabel,
      ),
    [facets.resource_types, isAdmin, localBuckets, resourceFilters, rowCounts.resourceTypes],
  );

  const filtersActive = Boolean(
    actorFilters.length ||
      actionFilters.length ||
      resourceFilters.length ||
      range !== DEFAULT_AUDIT_TIME_RANGE ||
      keyword.trim(),
  );

  function clearFilters() {
    setActorFilters([]);
    setActionFilters([]);
    setResourceFilters([]);
    setTimeSelection(defaultAuditTimeSelection());
    setKeyword("");
    setAppliedKeyword("");
    setPage(1);
  }

  const fields: FacetField[] = [
    {
      key: "actor",
      label: "Actor",
      ariaLabel: "Filter by actor",
      options: actorOptions,
      selected: actorFilters,
      onChange: (next) => {
        setActorFilters(next);
        setPage(1);
      },
    },
    {
      key: "action",
      label: "Action",
      ariaLabel: "Filter by action",
      options: actionOptions,
      selected: actionFilters,
      onChange: (next) => {
        setActionFilters(next);
        setPage(1);
      },
    },
    {
      key: "resource_type",
      label: "Resource type",
      ariaLabel: "Filter by resource type",
      options: resourceTypeOptions,
      selected: resourceFilters,
      onChange: (next) => {
        setResourceFilters(next);
        setPage(1);
      },
    },
  ];

  async function removeRow(id: number) {
    const response = await apiFetch(`/audits/${id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 204) {
      const body: unknown = await response.json().catch(() => null);
      message.error(explain(body, response.status));
      return;
    }
    message.success("Audit entry deleted");
    await load();
    void loadFacets();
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
      void loadFacets();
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
            title: "Actions",
            key: "actions",
            width: 72,
            align: "right",
            className: "px-3",
            render: (_value: unknown, row: AuditRow) => (
              <RowActionsMenu
                label={`Actions for audit entry ${row.id}`}
                items={[
                  {
                    key: "delete",
                    label: "Delete",
                    danger: true,
                    confirm: {
                      title: "Delete this audit entry?",
                      description: "This cannot be undone. Business writes remain append-only.",
                      okText: "Delete",
                      cancelText: "Cancel",
                    },
                    onSelect: () => removeRow(row.id),
                  },
                ]}
              />
            ),
          } satisfies TableColumnsType<AuditRow>[number],
        ]
      : []),
  ];

  const refreshButton = (
    <Button icon={<RefreshCw />} onClick={() => void load()}>
      Refresh
    </Button>
  );
  const content = (
    <>
      <FacetedFilterBar
        embedded={embedded}
        testId="audit-filter-bar"
        fields={fields}
        search={{
          value: keyword,
          onChange: setKeyword,
          label: "Search audit entries",
          placeholder: "Search actor, action, resource, or detail",
        }}
        controls={
          <TimeRangeField<AuditTimeRange>
            value={range}
            options={AUDIT_TIME_RANGE_OPTIONS}
            from={dateFrom}
            to={dateTo}
            error={rangeError}
            fromLabel="Recorded from"
            toLabel="Recorded to"
            onChange={(nextRange) => {
              setTimeSelection(
                nextRange === "custom"
                  ? { range: "custom", from: dateFrom, to: dateTo }
                  : { range: nextRange, from: "", to: "" },
              );
              setPage(1);
            }}
            onFromChange={(from) => {
              setTimeSelection({ range: "custom", from, to: dateTo });
              setPage(1);
            }}
            onToChange={(to) => {
              setTimeSelection({ range: "custom", from: dateFrom, to });
              setPage(1);
            }}
          />
        }
        shown={total}
        total={baselineTotal ?? total}
        onReset={clearFilters}
        resetDisabled={!filtersActive}
      />

      {error ? (
        <div className={embedded ? "border-b border-border px-4 py-3" : "mb-4"}>
          <Alert
            type="error"
            showIcon
            title="Could not load the audit list"
            description={error}
            action={
              <Button size="small" onClick={() => void load()}>
                Retry
              </Button>
            }
          />
        </div>
      ) : null}

      <div
        className={
          embedded ? "overflow-hidden" : "overflow-hidden rounded-lg border border-border bg-surface"
        }
      >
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
                  rangeError ? (
                    <EmptyHint
                      title="Adjust the date range above to load audit entries."
                      hint={rangeError}
                      action={
                        <Button size="small" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      }
                    />
                  ) : filtersActive ? (
                    <EmptyHint
                      title="No audit entries match these filters"
                      hint="Clear the filters to see the loaded page again."
                      action={
                        <Button size="small" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      }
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
        <section
          className={
            embedded
              ? "m-4 rounded-lg border border-destructive/30 bg-destructive/5 p-4"
              : "mt-6 rounded-lg border border-destructive/30 bg-destructive/5 p-4"
          }
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <Typography.Title level={3} className="m-0 text-base text-destructive">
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

  if (embedded) {
    return (
      <AdminTabLayout title="Audit Log" actions={refreshButton}>
        {content}
      </AdminTabLayout>
    );
  }

  return (
    <>
      <PageHeader title="Audit" extra={refreshButton} />
      {content}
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
  role_reset: "Role reset",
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
