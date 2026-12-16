"use client";

import { AlertTriangle, FolderX, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  Alert,
  App,
  Button,
  Modal,
  Spin,
  Table,
  Tag,
  Typography,
} from "@/components/ui/kit";
import type { TableColumnsType } from "@/components/ui/kit";
import {
  directoryStatusLabel,
  directoryStatusTone,
  readAdminPlugins,
  readPluginSource,
  type AdminPlugin,
  type AdminPluginsSnapshot,
  type PluginSource,
} from "@/lib/adminPlugins";
import { apiFetch } from "@/lib/api";
import { resetOperatorCatalogCache } from "@/lib/operatorCatalog";
import { formatInMacau, formatMacauCompact } from "@/lib/runDisplay";

const RELOAD_TOAST_KEY = "admin-plugins-reload";

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${status})`;
}

function Stat({
  label,
  value,
  hint,
  tone = "default",
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: "default" | "danger" | "success";
}) {
  return (
    <div className="rounded-lg border border-border bg-surface-2/40 p-3">
      <div className="text-[11px] font-medium uppercase tracking-wide text-fg-muted">
        {label}
      </div>
      <div
        className={
          tone === "danger"
            ? "mt-1 text-lg font-semibold text-destructive"
            : tone === "success"
              ? "mt-1 text-lg font-semibold text-emerald-600 dark:text-emerald-400"
              : "mt-1 text-lg font-semibold text-foreground"
        }
      >
        {value}
      </div>
      {hint ? <div className="mt-1 text-xs text-fg-muted">{hint}</div> : null}
    </div>
  );
}

function pluginColumns(
  onViewCode: (plugin: AdminPlugin) => void,
): TableColumnsType<AdminPlugin> {
  return [
  {
    title: "Name",
    dataIndex: "label",
    render: (_value, row) => (
      <div className="max-w-[20rem]">
        <div className="truncate font-medium" title={row.label}>
          {row.label}
        </div>
        {row.description ? (
          <div className="truncate text-xs text-fg-muted" title={row.description}>
            {row.description}
          </div>
        ) : null}
      </div>
    ),
  },
  {
    title: "Operator ID",
    dataIndex: "id",
    render: (_value, row) => <Typography.Text code>{row.id}</Typography.Text>,
  },
  { title: "Category", dataIndex: "category", width: 130 },
  {
    title: "Kind",
    dataIndex: "kind",
    width: 100,
    render: (_value, row) => (
      <Tag color={row.kind === "branch" ? "blue" : row.kind === "sensor" ? "green" : "default"}>
        {row.kind}
      </Tag>
    ),
  },
  {
    title: "File",
    dataIndex: "path",
    render: (_value, row) => (
      <div className="max-w-[24rem]">
        <div className="truncate font-mono text-xs" title={row.path || row.file}>
          {row.file || row.path}
        </div>
        {row.path && row.path !== row.file ? (
          <div className="truncate text-[11px] text-fg-muted" title={row.path}>
            {row.path}
          </div>
        ) : null}
      </div>
    ),
  },
  {
    title: "Modified",
    dataIndex: "modifiedAt",
    width: 190,
    render: (_value, row) => (
      <span
        className="whitespace-nowrap font-mono text-xs tabular-nums text-fg-secondary"
        title={row.modifiedAt ? formatInMacau(row.modifiedAt) : undefined}
      >
        {row.modifiedAt ? formatMacauCompact(row.modifiedAt) : "Unknown"}
      </span>
    ),
  },
  {
    title: "Source",
    key: "source",
    width: 110,
    render: (_value, row) => (
      <Button type="link" size="small" className="px-0" onClick={() => onViewCode(row)}>
        View code
      </Button>
    ),
  },
  ];
}

export function AdminPluginsPanel() {
  const { message } = App.useApp();
  const [snapshot, setSnapshot] = useState<AdminPluginsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourcePlugin, setSourcePlugin] = useState<AdminPlugin | null>(null);
  const [source, setSource] = useState<PluginSource | null>(null);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  // A ref, not only state: two clicks in the same tick would both read the
  // old `reloading` value before React renders the disabled button.
  const reloadingRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/admin/plugins");
      const body: unknown = await response.json().catch(() => null);
      const next = response.ok ? readAdminPlugins(body) : null;
      if (!next) {
        setError(
          response.ok
            ? "The plugin registry returned an unexpected response."
            : explain(body, response.status),
        );
        return;
      }
      setSnapshot(next);
    } catch (cause: unknown) {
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

  async function reload() {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    setError(null);
    try {
      const response = await apiFetch("/admin/plugins/reload", { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      const next = response.ok ? readAdminPlugins(body) : null;
      if (!next) {
        const detail = response.ok
          ? "The plugin registry returned an unexpected response."
          : explain(body, response.status);
        setError(detail);
        // One stable key replaces an earlier reload toast instead of stacking
        // duplicates when the button is clicked repeatedly.
        message.error({ content: detail, key: RELOAD_TOAST_KEY });
        return;
      }
      setSnapshot(next);
      // The catalog is cached for 30 seconds in the browser. Drop it now so
      // the Design palette reads the registry on its next mount.
      resetOperatorCatalogCache();
      message.success({
        content: "Plugins reloaded. The operator catalog now uses the new scan.",
        key: RELOAD_TOAST_KEY,
      });
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : "Request failed";
      setError(detail);
      message.error({ content: detail, key: RELOAD_TOAST_KEY });
    } finally {
      reloadingRef.current = false;
      setReloading(false);
    }
  }

  async function viewCode(plugin: AdminPlugin) {
    setSourcePlugin(plugin);
    setSource(null);
    setSourceError(null);
    setSourceLoading(true);
    try {
      const response = await apiFetch(
        `/admin/plugins/${encodeURIComponent(plugin.id)}/source`,
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setSourceError(explain(body, response.status));
        return;
      }
      const parsed = readPluginSource(body);
      if (!parsed) {
        setSourceError("The plugin source response has an unexpected format");
        return;
      }
      setSource(parsed);
    } catch (cause: unknown) {
      setSourceError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSourceLoading(false);
    }
  }

  function closeSource() {
    if (sourceLoading) return;
    setSourcePlugin(null);
    setSource(null);
    setSourceError(null);
  }

  const loaded = snapshot?.loaded ?? [];
  const errors = snapshot?.errors ?? [];
  const status = snapshot?.directoryStatus ?? "unset";
  const loadedHint = useMemo(
    () => (loaded.length === 1 ? "1 custom operator available" : `${loaded.length} custom operators available`),
    [loaded.length],
  );

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-4">
        <div className="max-w-3xl">
          <Typography.Text strong>Plugin registry</Typography.Text>
        </div>
        <Button
          type="primary"
          icon={<RefreshCw className="size-4" />}
          loading={reloading}
          disabled={reloading}
          onClick={() => void reload()}
          data-testid="admin-plugins-reload"
        >
          Reload plugins
        </Button>
      </div>

      {error && !snapshot ? (
        <div className="p-4">
          <Alert
            type="error"
            showIcon
            title="Could not read the plugin registry"
            description={error}
            action={
              <Button size="small" onClick={() => void load()} loading={loading}>
                Retry
              </Button>
            }
          />
        </div>
      ) : null}

      {!snapshot && loading ? (
        <div className="grid place-items-center p-10">
          <Spin />
        </div>
      ) : null}

      {snapshot ? (
        <>
          {error ? (
            <div className="px-4 pt-4">
              <Alert type="error" showIcon title="Reload failed" description={error} />
            </div>
          ) : null}

          <div
            className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-4"
            data-testid="admin-plugins-summary"
          >
            <Stat
              label="Plugins directory"
              value={
                <div className="flex flex-wrap items-center gap-2">
                  <Tag color={directoryStatusTone(status)}>{directoryStatusLabel(status)}</Tag>
                </div>
              }
              hint={
                snapshot.directory ? (
                  <span className="break-all font-mono text-[11px]">{snapshot.directory}</span>
                ) : (
                  "TASKOPS_PLUGINS_DIR is not set"
                )
              }
            />
            <Stat
              label="Loaded plugins"
              value={loaded.length}
              hint={loadedHint}
              tone={loaded.length > 0 ? "success" : "default"}
            />
            <Stat
              label="Load errors"
              value={errors.length}
              hint={errors.length === 0 ? "No files failed to load" : "See the red cards below"}
              tone={errors.length > 0 ? "danger" : "default"}
            />
            <Stat
              label="Last scan"
              value={
                <span className="text-xs font-medium">
                  {snapshot.lastScanAt ? formatInMacau(snapshot.lastScanAt) : "Not scanned yet"}
                </span>
              }
              hint="Reload forces an immediate rescan"
            />
          </div>

          <div className="border-t border-border" data-testid="admin-plugins-loaded">
            <div className="flex items-center justify-between gap-3 px-4 pt-4">
              <Typography.Title level={5} className="m-0 text-sm">
                Loaded plugins ({loaded.length})
              </Typography.Title>
            </div>
            {loaded.length === 0 ? (
              <div className="flex flex-col items-center gap-3 px-6 py-10 text-center" data-testid="admin-plugins-empty">
                <FolderX className="size-7 text-fg-muted/70" aria-hidden="true" />
                <div>
                  <div className="text-sm font-medium text-foreground">
                    No custom operators are mounted
                  </div>
                  <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-xs">
                    Mount a host folder read-only and point <code>TASKOPS_PLUGINS_DIR</code> at it.
                    In Docker Compose the default is <code>./plugins:/plugins:ro</code> with{" "}
                    <code>TASKOPS_PLUGINS_DIR=/plugins</code>. Drop a Python file with a{" "}
                    <code>MANIFEST</code> there, then reload.
                  </Typography.Paragraph>
                  <Typography.Paragraph type="secondary" className="mt-2 mb-0 text-xs">
                    See <code>docs/custom-operators.md</code> for the manifest, parameter types,
                    connection helpers, and branch plugins.
                  </Typography.Paragraph>
                </div>
              </div>
            ) : (
              <div className="p-4 pt-3">
                <div className="overflow-hidden rounded-lg border border-border">
                  <Table<AdminPlugin>
                    size="middle"
                    rowKey="id"
                    columns={pluginColumns((plugin) => void viewCode(plugin))}
                    dataSource={loaded}
                    pagination={false}
                    scroll={{ x: 980 }}
                  />
                </div>
              </div>
            )}
          </div>

          {errors.length > 0 ? (
            <div className="border-t border-border p-4" data-testid="admin-plugins-errors">
              <div className="mb-2 flex items-center gap-2 text-sm font-medium text-destructive">
                <AlertTriangle className="size-4" aria-hidden="true" />
                Load errors ({errors.length})
              </div>
              <div className="flex flex-col gap-2">
                {errors.map((row, index) => (
                  <div
                    key={`${row.file}-${index}`}
                    data-testid="plugin-error-card"
                    className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-950 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-100"
                  >
                    <div className="break-all font-mono text-xs font-semibold">{row.file}</div>
                    <div className="mt-1 break-words text-xs opacity-90">{row.error}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

        </>
      ) : null}

      <Modal
        title={
          sourcePlugin
            ? `View code · ${sourcePlugin.label}`
            : "Plugin source"
        }
        open={sourcePlugin !== null}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              data-testid="plugin-source-close"
              onClick={closeSource}
              disabled={sourceLoading}
            >
              Close
            </Button>
          </div>
        }
        onCancel={closeSource}
        width={860}
      >
        {sourceLoading ? (
          <div className="grid place-items-center py-12">
            <Spin />
          </div>
        ) : sourceError ? (
          <Alert type="error" showIcon title="Could not read the plugin source" description={sourceError} />
        ) : source ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
              <span className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono">
                {source.path || source.file}
              </span>
              <span className="tabular-nums">{source.bytes} bytes</span>
              {source.modifiedAt ? (
                <span className="tabular-nums">Modified {formatInMacau(source.modifiedAt)}</span>
              ) : null}
              <span className="ml-auto rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px]">
                Read-only
              </span>
            </div>
            <pre
              data-testid="plugin-source-code"
              className="max-h-[60vh] overflow-auto rounded-lg border border-border bg-surface-2/50 p-3 font-mono text-xs leading-5 text-foreground"
            >
              <code>{source.content}</code>
            </pre>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
