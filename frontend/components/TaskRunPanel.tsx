"use client";

import { Ban, Loader2, Play, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useSession } from "@/components/SessionGate";
import { parseRunArtifacts, type RunArtifact } from "@/components/RunArtifactsPanel";
import { TaskRunLogs } from "@/components/TaskRunLogs";
import { RunInputsForm } from "@/components/RunInputsForm";
import { App, Alert, Button, Select, Tooltip } from "@/components/ui/kit";
import {
  defaultRunVersion,
  parseVersionOptions,
  versionOptionLabel,
  type VersionOption,
} from "@/lib/activeVersion";
import { apiFetch } from "@/lib/api";
import {
  getQueryCache,
  getQueryCacheEpoch,
  invalidateQueryCacheForStatus,
  setQueryCache,
} from "@/lib/queryCache";
import {
  defaultsOf,
  fieldErrorsFrom,
  readSchemaFields,
  requiredFieldErrors,
  toSubmission,
  type InputField,
  type InputFieldErrors,
  type InputFormValues,
} from "@/lib/runInputs";
import { isSessionEnding } from "@/lib/session";
import {
  isRunActive,
  readRunLogs,
  type LogViewMode,
  type RunLogs,
} from "@/lib/taskWorkspace";

type CachedVersionMeta = {
  options: VersionOption[];
  canSelectVersion: boolean;
  chosenId: number | null;
  chosenVersion: number | null;
  unpublished: boolean;
};

export function TaskRunPanel({
  taskId,
  published,
  taskEnabled = true,
  canTrigger,
  canCancel,
  canDownloadArtifacts = false,
  viewRunId,
  refreshToken,
  onViewRun,
}: {
  taskId: number;
  published: boolean;
  taskEnabled?: boolean;
  canTrigger: boolean;
  canCancel: boolean;
  canDownloadArtifacts?: boolean;
  viewRunId: number | null;
  refreshToken: number;
  onViewRun: (runId: number | null) => void;
}) {
  const { message } = App.useApp();
  const { me } = useSession();
  const manualTriggersBlocked =
    me?.scheduler_paused?.paused === true &&
    me?.scheduler_paused?.block_manual_triggers === true;
  const versionsCacheKey = `task-versions:${taskId}`;
  const cachedMeta = getQueryCache<CachedVersionMeta>(versionsCacheKey);
  const initialVersionId = published ? (cachedMeta?.chosenId ?? null) : null;
  const cachedSchema =
    initialVersionId !== null
      ? getQueryCache<InputField[]>(`task-schema:${taskId}:${initialVersionId}`)
      : undefined;
  const [versionId, setVersionId] = useState<number | null>(initialVersionId);
  const [versionNumber, setVersionNumber] = useState<number | null>(
    published ? (cachedMeta?.chosenVersion ?? null) : null,
  );
  const [versionOptions, setVersionOptions] = useState<VersionOption[]>(
    () => cachedMeta?.options ?? [],
  );
  const [canSelectVersion, setCanSelectVersion] = useState(
    () => cachedMeta?.canSelectVersion ?? false,
  );
  const [fields, setFields] = useState<InputField[]>(() => cachedSchema ?? []);
  const [schemaLoading, setSchemaLoading] = useState(
    () => !(cachedMeta?.unpublished || !published) && cachedSchema === undefined,
  );
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [unpublished, setUnpublished] = useState(
    () => (cachedMeta ? cachedMeta.unpublished || !published : false),
  );
  const [values, setValues] = useState<InputFormValues>(() =>
    cachedSchema ? defaultsOf(cachedSchema, {}) : {},
  );
  const [errors, setErrors] = useState<InputFieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [logs, setLogs] = useState<RunLogs | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logView, setLogView] = useState<LogViewMode>("all");
  const [artifactsState, setArtifactsState] = useState<{
    runId: number;
    artifacts: RunArtifact[];
    truncated: boolean;
  } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [schemaReloadToken, setSchemaReloadToken] = useState(0);
  const versionsCompletedTriggerRef = useRef({ refreshToken, reloadToken });

  useEffect(() => {
    let cancelled = false;
    const epoch = getQueryCacheEpoch();
    const timer = window.setTimeout(() => {
      void loadVersions();
    }, 0);

    async function loadVersions() {
      if (isSessionEnding()) {
        setSchemaLoading(false);
        return;
      }
      const existing = getQueryCache<CachedVersionMeta>(versionsCacheKey);
      if (!existing) {
        setSchemaLoading(true);
        setUnpublished(false);
        setFields([]);
        setValues({});
        setErrors({});
        setVersionId(null);
        setVersionNumber(null);
        setVersionOptions([]);
        setCanSelectVersion(false);
      } else if (
        published &&
        !existing.unpublished &&
        existing.chosenId !== null &&
        getQueryCache<InputField[]>(`task-schema:${taskId}:${existing.chosenId}`) === undefined
      ) {
        setSchemaLoading(true);
      }
      setSchemaError(null);
      try {
        const [response, taskResponse] = await Promise.all([
          apiFetch(`/dags/${taskId}/versions`),
          apiFetch(`/dags/${taskId}`),
        ]);
        const [body, taskBody]: [unknown, unknown] = await Promise.all([
          response.json().catch(() => null),
          taskResponse.json().catch(() => null),
        ]);
        if (cancelled) return;
        if (!response.ok || !Array.isArray(body)) {
          invalidateQueryCacheForStatus(versionsCacheKey, response.status);
          setSchemaLoading(false);
          setSchemaError(explain(body, response.status));
          return;
        }
        const options = parseVersionOptions(body);
        const chosen = defaultRunVersion(options);
        const canSelect =
          taskResponse.ok &&
          taskBody !== null &&
          typeof taskBody === "object" &&
          (taskBody as { can_select_version?: unknown }).can_select_version === true;
        const isUnpublished = chosen === null || !published;
        setQueryCache<CachedVersionMeta>(
          versionsCacheKey,
          {
            options,
            canSelectVersion: canSelect,
            chosenId: isUnpublished ? null : chosen.id,
            chosenVersion: isUnpublished ? null : chosen.version,
            unpublished: isUnpublished,
          },
          { epoch },
        );
        const prevTrigger = versionsCompletedTriggerRef.current;
        const shouldForceSchemaReload =
          prevTrigger.refreshToken !== refreshToken || prevTrigger.reloadToken !== reloadToken;
        versionsCompletedTriggerRef.current = { refreshToken, reloadToken };
        setCanSelectVersion(canSelect);
        setVersionOptions(options);
        if (isUnpublished) {
          setVersionId(null);
          setVersionNumber(null);
          setFields([]);
          setSchemaLoading(false);
          setUnpublished(true);
          return;
        }
        setUnpublished(false);
        setVersionId(chosen.id);
        setVersionNumber(chosen.version);
        if (shouldForceSchemaReload) {
          setSchemaReloadToken((value) => value + 1);
        }
      } catch (cause: unknown) {
        if (cancelled) return;
        setSchemaLoading(false);
        setSchemaError(cause instanceof Error ? cause.message : "Request failed");
      }
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [taskId, versionsCacheKey, refreshToken, reloadToken, published]);

  useEffect(() => {
    if (versionId === null) return;
    let cancelled = false;
    const epoch = getQueryCacheEpoch();
    const schemaCacheKey = `task-schema:${taskId}:${versionId}`;
    const timer = window.setTimeout(() => {
      void loadSchema();
    }, 0);

    async function loadSchema() {
      if (isSessionEnding()) {
        setSchemaLoading(false);
        return;
      }
      const existing = getQueryCache<InputField[]>(schemaCacheKey);
      if (existing) {
        setFields(existing);
        setValues((current) => (Object.keys(current).length > 0 ? current : defaultsOf(existing, {})));
        setSchemaLoading(false);
      } else {
        setSchemaLoading(true);
      }
      setSchemaError(null);
      try {
        const response = await apiFetch(
          `/dags/${taskId}/input-schema?dag_version_id=${versionId}`,
        );
        const body: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok) {
          invalidateQueryCacheForStatus(schemaCacheKey, response.status);
          setSchemaError(explain(body, response.status));
          setFields([]);
          return;
        }
        const loaded = readSchemaFields(body);
        setQueryCache(schemaCacheKey, loaded, { epoch });
        setFields(loaded);
        setValues((current) =>
          existing && Object.keys(current).length > 0 ? defaultsOf(loaded, current) : defaultsOf(loaded, {}),
        );
        setErrors({});
      } catch (cause: unknown) {
        if (cancelled) return;
        setSchemaError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (!cancelled) setSchemaLoading(false);
      }
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [taskId, versionId, schemaReloadToken]);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    let startTimer = 0;
    const controller = new AbortController();

    if (viewRunId === null) {
      startTimer = window.setTimeout(() => {
        setLogs(null);
        setLogsError(null);
        setLogsLoading(false);
      }, 0);
      return () => {
        stopped = true;
        window.clearTimeout(startTimer);
      };
    }

    async function poll() {
      if (isSessionEnding()) return;
      try {
        const viewQuery = logView === "output" ? "?view=output" : "";
        const response = await apiFetch(`/runs/${viewRunId}/logs${viewQuery}`, {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) {
          setLogsError(explain(body, response.status));
          return;
        }
        const next = readRunLogs(body);
        if (next) {
          setLogs(next);
          setLogsError(null);
        }
        if (next && isRunActive(next.status)) {
          timer = window.setTimeout(() => {
            if (!stopped) void poll();
          }, 1500);
        }
      } catch (cause: unknown) {
        if (stopped || (cause instanceof DOMException && cause.name === "AbortError")) return;
        setLogsError(cause instanceof Error ? cause.message : "Request failed");
      }
    }

    startTimer = window.setTimeout(() => {
      setLogs(null);
      setLogsError(null);
      setLogsLoading(true);
      void poll().finally(() => {
        if (!stopped) setLogsLoading(false);
      });
    }, 0);
    return () => {
      stopped = true;
      window.clearTimeout(startTimer);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [viewRunId, reloadToken, refreshToken, logView]);

  async function triggerRun() {
    if (submitting || versionId === null || !taskEnabled || manualTriggersBlocked) return;
    const missing = requiredFieldErrors(fields, values);
    if (Object.keys(missing).length > 0) {
      setErrors(missing);
      message.error("Fill the required inputs before running");
      return;
    }
    setSubmitting(true);
    setErrors({});
    try {
      const inputs = await toSubmission(fields, values);
      // Runners always trigger the current active version on the server; only
      // admins/editors send an explicit version choice.
      const payload = canSelectVersion ? { dag_version_id: versionId, inputs } : { inputs };
      const response = await apiFetch(`/dags/${taskId}/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      const rejected = response.status === 422 ? fieldErrorsFrom(body) : null;
      if (rejected) {
        setErrors(rejected);
        message.error("Inputs were rejected. Fix the fields and run again.");
        return;
      }
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const runId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (runId === null) {
        message.error("Run was accepted but the response had no run id");
        return;
      }
      message.success(`Run ${runId} started`);
      onViewRun(runId);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSubmitting(false);
    }
  }

  async function cancelRun() {
    if (viewRunId === null || cancelling) return;
    setCancelling(true);
    try {
      const response = await apiFetch(`/runs/${viewRunId}/cancel`, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("Run cancelled");
      setReloadToken((value) => value + 1);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCancelling(false);
    }
  }

  const active = isRunActive(logs?.status);
  const logsStatus = logs?.status ?? null;

  useEffect(() => {
    if (viewRunId === null || !canDownloadArtifacts) return;
    const targetRunId = viewRunId;
    let stopped = false;
    let timer = 0;
    const controller = new AbortController();

    async function loadArtifacts() {
      if (isSessionEnding()) return;
      try {
        const response = await apiFetch(`/runs/${targetRunId}/artifacts`, {
          signal: controller.signal,
        });
        const body: unknown = await response.json().catch(() => null);
        if (stopped) return;
        if (!response.ok) return;
        const parsed = parseRunArtifacts(body);
        if (!parsed) return;
        setArtifactsState({
          runId: targetRunId,
          artifacts: parsed.artifacts,
          truncated: parsed.truncated,
        });
      } catch (cause: unknown) {
        if (stopped || (cause instanceof DOMException && cause.name === "AbortError")) return;
      }
    }

    const startTimer = window.setTimeout(() => {
      void loadArtifacts().finally(() => {
        if (stopped || !isRunActive(logsStatus)) return;
        const poll = () => {
          timer = window.setTimeout(() => {
            if (stopped) return;
            void loadArtifacts().finally(() => {
              if (!stopped) poll();
            });
          }, 1500);
        };
        poll();
      });
    }, 0);

    return () => {
      stopped = true;
      window.clearTimeout(startTimer);
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [viewRunId, canDownloadArtifacts, logsStatus, reloadToken, refreshToken]);

  const currentArtifacts =
    canDownloadArtifacts && viewRunId !== null && artifactsState?.runId === viewRunId
      ? artifactsState.artifacts
      : [];
  const currentArtifactsTruncated =
    canDownloadArtifacts && viewRunId !== null && artifactsState?.runId === viewRunId
      ? artifactsState.truncated
      : false;
  const runTooltip = manualTriggersBlocked
    ? "Maintenance mode is active: manual triggers are temporarily disabled."
    : undefined;
  const runButton = (
    <Button
      type="primary"
      onClick={() => void triggerRun()}
      disabled={
        !canTrigger ||
        !published ||
        !taskEnabled ||
        manualTriggersBlocked ||
        versionId === null ||
        submitting ||
        schemaLoading
      }
      loading={submitting}
    >
      <Play className="size-4" aria-hidden="true" />
      Run task
    </Button>
  );

  return (
    <div className="flex min-h-[calc(100dvh-19rem)] flex-col gap-4">
      <section
        aria-label="Run parameters"
        className="rounded-xl border border-border bg-card p-4 shadow-sm"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">Run</h2>
            {versionNumber !== null && !canSelectVersion ? (
              <p className="mt-1 text-xs text-fg-muted">
                <span
                  data-testid="active-version-badge"
                  className="inline-flex items-center rounded-full border border-border bg-surface-2 px-2 py-0.5 text-xs font-medium text-fg-secondary"
                >
                  Active version · v{versionNumber}
                </span>
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {versionNumber !== null && canSelectVersion ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-fg-muted">Version</span>
                <Select<number>
                  aria-label="Version"
                  style={{ width: 180 }}
                  value={versionId ?? undefined}
                  onChange={(value) => {
                    const row = versionOptions.find((item) => item.id === value);
                    if (!row || row.archived) return;
                    setVersionId(row.id);
                    setVersionNumber(row.version);
                  }}
                  options={versionOptions.map((row) => ({
                    value: row.id,
                    label: versionOptionLabel(row),
                    disabled: row.archived === true,
                  }))}
                />
              </div>
            ) : null}
            {canCancel && viewRunId !== null && active ? (
              <Button danger loading={cancelling} onClick={() => void cancelRun()}>
                <Ban className="size-4" aria-hidden="true" />
                Cancel
              </Button>
            ) : null}
            {runTooltip ? (
              <Tooltip title={runTooltip}>
                <span className="inline-flex" tabIndex={0}>
                  {runButton}
                </span>
              </Tooltip>
            ) : (
              runButton
            )}
          </div>
        </div>

        {schemaError ? (
          <Alert
            type="error"
            showIcon
            style={{ marginTop: 12 }}
            title="Inputs could not be loaded"
            description={schemaError}
            action={
              <Button size="small" onClick={() => setReloadToken((value) => value + 1)}>
                Retry
              </Button>
            }
          />
        ) : null}

        {unpublished && !schemaError ? (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            title="No published version yet"
            description="Publish a version in Design before running this task."
          />
        ) : null}

        {schemaLoading ? (
          <p className="mt-3 inline-flex items-center gap-2 text-xs text-fg-muted">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Loading inputs
          </p>
        ) : fields.length === 0 && !schemaError && !unpublished ? (
          <p className="mt-3 inline-flex items-center gap-1.5 text-xs text-fg-muted">
            <Sparkles className="size-3.5" aria-hidden="true" />
            No inputs. This task runs with its published defaults.
          </p>
        ) : fields.length > 0 ? (
          <div className="mt-1 rounded-lg border border-border/70 bg-surface-2/30 p-3">
            <p className="text-xs font-medium text-fg-secondary">Parameters</p>
            <RunInputsForm
              fields={fields}
              values={values}
              errors={errors}
              onChange={setValues}
            />
          </div>
        ) : null}

        {!taskEnabled ? (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            title="Task is disabled"
            description="Re-enable this task to run it formally. You can still edit, debug, and dry-run it while it is disabled."
          />
        ) : null}

        {manualTriggersBlocked && taskEnabled ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 12 }}
            title="Manual triggers temporarily disabled"
            description="Maintenance mode is active: manual triggers are temporarily disabled. Editors and admins can still use debug, dry-run, and try-run in Design."
          />
        ) : null}

        {!canTrigger && taskEnabled ? (
          <p className="mt-3 text-xs text-fg-muted">
            You can read this task but cannot trigger a run.
          </p>
        ) : null}
      </section>

      <TaskRunLogs
        runId={viewRunId}
        logs={logs}
        loading={logsLoading}
        error={logsError}
        onRetry={() => setReloadToken((value) => value + 1)}
        artifacts={currentArtifacts}
        artifactsTruncated={currentArtifactsTruncated}
        canDownloadArtifacts={canDownloadArtifacts}
        logView={logView}
        onLogViewChange={setLogView}
      />
    </div>
  );
}

function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown; holder?: { run_id?: unknown; status?: unknown } };
    const holder = record.holder;
    if (holder && typeof holder.run_id === "number") {
      const held = typeof holder.status === "string" ? ` (${holder.status})` : "";
      return `Concurrency limit reached. Run ${holder.run_id}${held} is still active.`;
    }
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
