"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";

import { Alert, App, Button, Switch, Tag, Typography } from "@/components/ui/kit";
import { ListSearch } from "@/components/ListSearch";
import { apiFetch } from "@/lib/api";
import {
  filterApiDocsGroups,
  operationKey,
  readApiDocsSetting,
  type ApiDocsGroup,
  type ApiDocsSetting,
} from "@/lib/apiDocsSettings";
import { apiDocsHref } from "@/lib/returnPath";

const METHOD_TONES: Record<string, string> = {
  GET: "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  POST: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  PUT: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  PATCH:
    "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-300",
  DELETE:
    "border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
};

async function explain(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${response.status})`;
}

function sameSelection(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false;
  for (const key of left) {
    if (!right.has(key)) return false;
  }
  return true;
}

export function ApiDocsVisibilityCard() {
  const { message } = App.useApp();
  const [groups, setGroups] = useState<ApiDocsGroup[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [defaultCount, setDefaultCount] = useState(8);
  const [customised, setCustomised] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback((setting: ApiDocsSetting) => {
    setGroups(setting.groups);
    const next = new Set(setting.selectedKeys);
    setSelected(next);
    setSaved(new Set(next));
    setDefaultCount(setting.defaultCount);
    setCustomised(setting.customised);
    setError(null);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await apiFetch("/admin/settings/api-docs");
      if (!response.ok) {
        setError(await explain(response));
        return;
      }
      const setting = readApiDocsSetting(await response.json().catch(() => null));
      if (setting === null) {
        setError("The server returned an unexpected API docs setting");
        return;
      }
      apply(setting);
    } finally {
      setLoading(false);
    }
  }, [apply]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const allOperations = useMemo(
    () => groups.flatMap((group) => group.operations),
    [groups],
  );
  const filteredGroups = useMemo(
    () => filterApiDocsGroups(groups, query),
    [groups, query],
  );
  const dirty = !sameSelection(selected, saved);
  const internalSelected = useMemo(() => {
    const count = allOperations.filter(
      (operation) =>
        operation.internalAdmin &&
        selected.has(operationKey(operation.method, operation.path)),
    ).length;
    return count;
  }, [allOperations, selected]);

  function toggle(key: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  async function save() {
    const operations = allOperations
      .filter((operation) =>
        selected.has(operationKey(operation.method, operation.path)),
      )
      .map((operation) => ({ method: operation.method, path: operation.path }));
    setSaving(true);
    try {
      const response = await apiFetch("/admin/settings/api-docs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operations }),
      });
      if (!response.ok) {
        message.error(await explain(response));
        return;
      }
      const setting = readApiDocsSetting(await response.json().catch(() => null));
      if (setting === null) {
        message.error("The server returned an unexpected API docs setting");
        return;
      }
      apply(setting);
      message.success("Public API reference updated. The change applies immediately.");
    } finally {
      setSaving(false);
    }
  }

  async function reset() {
    setSaving(true);
    try {
      const response = await apiFetch("/admin/settings/api-docs/reset", {
        method: "POST",
      });
      if (!response.ok) {
        message.error(await explain(response));
        return;
      }
      const setting = readApiDocsSetting(await response.json().catch(() => null));
      if (setting === null) {
        message.error("The server returned an unexpected API docs setting");
        return;
      }
      apply(setting);
      message.success(`Reset to the ${setting.defaultCount} default operations`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      data-testid="api-docs-visibility-card"
      className="rounded-lg border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <Typography.Title level={5} className="m-0 text-base">
            API Docs Public Visibility
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-sm">
            Choose which operations the unauthenticated <code>/api-docs</code>{" "}
            reference shows and its Try-it-out bridge accepts. Saving applies
            immediately, without a restart. This only changes documentation
            visibility: every operation keeps its normal backend session and
            role checks.
          </Typography.Paragraph>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Link
            href={apiDocsHref("/admin?tab=api-docs")}
            className="inline-flex h-8 items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-fg-secondary outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            Open API Reference
          </Link>
          <span className="rounded-full border border-border bg-surface-2 px-2.5 py-1 text-xs text-fg-secondary">
            {customised ? "Custom selection" : "Using defaults"}
          </span>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <ListSearch
          label="Search API operations"
          value={query}
          onChange={setQuery}
        />
        <span
          data-testid="api-docs-selected-count"
          className="text-xs tabular-nums text-fg-secondary"
        >
          {selected.size} of {allOperations.length} selected · {defaultCount} default
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            data-testid="api-docs-reset"
            disabled={loading || saving}
            onClick={() => void reset()}
          >
            Reset to default ({defaultCount})
          </Button>
          <Button
            data-testid="api-docs-save"
            type="primary"
            loading={saving}
            disabled={loading || !dirty}
            onClick={() => void save()}
          >
            Save
          </Button>
        </div>
      </div>

      {error ? (
        <Alert type="error" showIcon className="mt-3" description={error} />
      ) : null}

      {internalSelected > 0 ? (
        <Alert
          type="warning"
          showIcon
          className="mt-3"
          title={`${internalSelected} internal/admin ${
            internalSelected === 1 ? "operation is" : "operations are"
          } published`}
          description="Publishing an internal operation does not relax authentication. Anonymous calls still receive 401 and a non-admin session still receives 403 from the backend."
        />
      ) : null}

      <div className="mt-3 max-h-[36rem] overflow-y-auto rounded-lg border border-border">
        {loading ? (
          <div className="px-4 py-10 text-center text-sm text-fg-muted" role="status">
            Loading API operations…
          </div>
        ) : filteredGroups.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-fg-muted">
            No operations match this search.
          </div>
        ) : (
          filteredGroups.map((group) => (
            <section
              key={group.label}
              className="border-t border-border first:border-t-0"
            >
              <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2/95 px-4 py-2 backdrop-blur">
                <Typography.Text strong className="text-sm">
                  {group.label}
                </Typography.Text>
                <span className="text-xs tabular-nums text-fg-muted">
                  {group.operations.length}{" "}
                  {group.operations.length === 1 ? "operation" : "operations"}
                </span>
              </header>
              <div>
                {group.operations.map((operation) => {
                  const key = operationKey(operation.method, operation.path);
                  return (
                    <div
                      key={key}
                      data-operation-key={key}
                      className="flex items-start gap-3 border-b border-border/60 px-4 py-2.5 last:border-b-0"
                    >
                      <Switch
                        aria-label={`Publish ${key}`}
                        checked={selected.has(key)}
                        disabled={saving || loading}
                        onChange={() => toggle(key)}
                      />
                      <span
                        className={`mt-0.5 inline-flex w-16 shrink-0 justify-center rounded border px-1.5 py-0.5 font-mono text-[0.68rem] font-semibold ${
                          METHOD_TONES[operation.method] ??
                          "border-border bg-surface-2 text-fg-secondary"
                        }`}
                      >
                        {operation.method}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="break-all font-mono text-xs text-foreground">
                            {operation.path}
                          </code>
                          {operation.isDefault ? (
                            <Tag color="blue">Default</Tag>
                          ) : null}
                          {operation.internalAdmin ? (
                            <Tag
                              color="orange"
                              title="Requires a signed-in session and usually a global admin role. Publishing it never bypasses backend authorization."
                            >
                              Internal / Admin
                            </Tag>
                          ) : null}
                        </div>
                        {operation.summary ? (
                          <p className="mt-0.5 text-xs text-fg-muted">
                            {operation.summary}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </section>
  );
}
