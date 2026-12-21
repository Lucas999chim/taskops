"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { useSession } from "@/components/SessionGate";
import { Alert, Button, Input, Select, Switch, Tag, Typography } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { useConnectionLists, type NamedConnection } from "@/lib/connectionCatalog";
import { canManageConnections } from "@/lib/editorAccess";
import {
  EMPTY_FAILURE_ALERTS,
  SLA_MAX_SECONDS,
  SLA_MIN_SECONDS,
  channelStatusLabel,
  failureAlertsFormDirty,
  formatSlaSeconds,
  formFromFailureAlerts,
  hasValidationErrors,
  parseSlaSeconds,
  payloadFromFailureAlertsForm,
  readFailureAlerts,
  readFailureAlertTestResult,
  slaSecondsError,
  validateFailureAlertsForm,
  type FailureAlertsForm,
  type FailureAlertsState,
  type FailureAlertTestResult,
} from "@/lib/failureAlerts";

const panelStyle = {
  background: "var(--surface)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  padding: 20,
} as const;

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (detail && typeof detail === "object" && "message" in detail) {
      const message = (detail as { message?: unknown }).message;
      if (typeof message === "string") return message;
    }
  }
  return `Request failed (${status})`;
}

function errorText(message: string | null) {
  if (!message) return null;
  return (
    <p role="alert" className="m-0 mt-1 text-xs text-destructive">
      {message}
    </p>
  );
}

function connectionOptions(
  rows: readonly NamedConnection[],
  selected: string,
): { value: string; label: string; disabled?: boolean }[] {
  const options: { value: string; label: string; disabled?: boolean }[] = rows.map((row) => ({
    value: row.id,
    label: row.name,
  }));
  if (selected !== "" && !rows.some((row) => row.id === selected)) {
    options.push({
      value: selected,
      label: `Connection #${selected} (unavailable)`,
      disabled: true,
    });
  }
  return options;
}

export function FailureAlertsSettings({
  taskId,
  allowConfigure,
  onDirtyChange,
  onSaved,
}: {
  taskId: string;
  allowConfigure: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (state: FailureAlertsState) => void;
}) {
  const { me } = useSession();
  const [saved, setSaved] = useState<FailureAlertsState | null>(null);
  const [baseline, setBaseline] = useState<FailureAlertsForm | null>(null);
  const [form, setForm] = useState<FailureAlertsForm>(() =>
    formFromFailureAlerts(EMPTY_FAILURE_ALERTS),
  );
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorTitle, setErrorTitle] = useState("Could not load failure alerts");
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<FailureAlertTestResult | null>(null);

  const canListConnections = allowConfigure && Boolean(me?.can_read_connections);
  const connections = useConnectionLists(canListConnections, canManageConnections(me));

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setErrorTitle("Could not load failure alerts");
    try {
      const response = await apiFetch(`/dags/${taskId}/failure-alerts`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setSaved(null);
        setBaseline(null);
        setError(explain(body, response.status));
        return;
      }
      const parsed = readFailureAlerts(body);
      if (!parsed) {
        setSaved(null);
        setBaseline(null);
        setError("Failure alert settings have an unexpected format");
        return;
      }
      const nextForm = formFromFailureAlerts(parsed);
      setSaved(parsed);
      setForm(nextForm);
      setBaseline(nextForm);
    } catch (cause: unknown) {
      setSaved(null);
      setBaseline(null);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const validation = useMemo(() => validateFailureAlertsForm(form), [form]);
  const hasErrors = hasValidationErrors(validation);
  const dirty = failureAlertsFormDirty(baseline, form);
  const slaPreview =
    slaSecondsError(form.slaSeconds) === null && form.slaSeconds.trim() !== ""
      ? formatSlaSeconds(parseSlaSeconds(form.slaSeconds))
      : null;

  useEffect(() => {
    onDirtyChange?.(allowConfigure && dirty);
  }, [allowConfigure, dirty, onDirtyChange]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  const smtpOptions = useMemo(
    () => connectionOptions(connections.smtp, form.smtpConnectionId),
    [connections.smtp, form.smtpConnectionId],
  );
  const httpOptions = useMemo(
    () => connectionOptions(connections.http, form.httpConnectionId),
    [connections.http, form.httpConnectionId],
  );

  function update<K extends keyof FailureAlertsForm>(key: K, value: FailureAlertsForm[K]) {
    setNotice(null);
    setTestResult(null);
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save() {
    if (saving || loading || hasErrors) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    setErrorTitle("Could not save failure alerts");
    try {
      const response = await apiFetch(`/dags/${taskId}/failure-alerts`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payloadFromFailureAlertsForm(form)),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(explain(body, response.status));
        return;
      }
      const parsed = readFailureAlerts(body);
      if (!parsed) {
        setError("Failure alert settings have an unexpected format");
        return;
      }
      const nextForm = formFromFailureAlerts(parsed);
      setSaved(parsed);
      setForm(nextForm);
      setBaseline(nextForm);
      setTestResult(null);
      setNotice("Failure alerts saved");
      onSaved?.(parsed);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    if (testing || loading || hasErrors) return;
    setTesting(true);
    setError(null);
    setNotice(null);
    setTestResult(null);
    setErrorTitle("Could not send test alert");
    try {
      const response = await apiFetch(`/dags/${taskId}/failure-alerts/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payloadFromFailureAlertsForm(form)),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(explain(body, response.status));
        return;
      }
      const parsed = readFailureAlertTestResult(body);
      if (!parsed) {
        setError("Test alert result has an unexpected format");
        return;
      }
      setTestResult(parsed);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setTesting(false);
    }
  }

  // SLA warnings reuse the task's Email/Webhook channels, so channels stay
  // editable while an SLA threshold is entered even if failure alerts are off.
  const channelsActive = form.alertOnFailure || form.slaSeconds.trim() !== "";
  const emailDisabled = !allowConfigure || loading || !channelsActive;
  const webhookDisabled = !allowConfigure || loading || !channelsActive;

  return (
    <section id="failure-alerts" data-testid="failure-alerts-settings" aria-label="Failure Alerts">
      <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 0 8px" }}>
        <Typography.Title level={5} style={{ margin: 0, fontSize: 16 }}>
          Failure Alerts
        </Typography.Title>
        {saved ? (
          <Tag>
            {saved.alert_on_failure
              ? "Enabled"
              : saved.sla_seconds !== null
                ? "SLA only"
                : "Off"}
          </Tag>
        ) : null}
        {allowConfigure && dirty ? <Tag color="orange">Unsaved</Tag> : null}
      </div>
      <div style={panelStyle}>
        {error ? (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 12 }}
            title={errorTitle}
            description={error}
            action={
              !saved ? (
                <Button size="small" onClick={() => void load()}>
                  Retry
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {notice ? (
          <Alert type="success" showIcon style={{ marginBottom: 12 }} title={notice} />
        ) : null}

        {!allowConfigure ? (
          <div data-testid="failure-alerts-readonly" className="flex flex-col gap-3 text-sm">
            <p className="m-0 text-fg-secondary">
              Read-only. A task editor can change failure alert settings.
            </p>
            {loading ? (
              <p className="m-0 text-fg-muted">Loading failure alert settings…</p>
            ) : saved ? (
              <dl className="m-0 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-2">
                <dt className="text-fg-muted">Failure alerts</dt>
                <dd className="m-0">{saved.alert_on_failure ? "Enabled" : "Off"}</dd>
                <dt className="text-fg-muted">SLA warning</dt>
                <dd className="m-0">
                  {saved.sla_seconds === null
                    ? "Off"
                    : `${formatSlaSeconds(saved.sla_seconds)} (${saved.sla_seconds} seconds)`}
                </dd>
                <dt className="text-fg-muted">Email</dt>
                <dd className="m-0 break-words">
                  {saved.email_enabled
                    ? `Enabled · SMTP connection #${saved.smtp_connection_id ?? "—"} · To: ${
                        saved.email_to.join(", ") || "—"
                      }${saved.email_cc.length ? ` · Cc: ${saved.email_cc.join(", ")}` : ""}${
                        saved.email_bcc.length ? ` · Bcc: ${saved.email_bcc.join(", ")}` : ""
                      }`
                    : "Off"}
                </dd>
                <dt className="text-fg-muted">Webhook</dt>
                <dd className="m-0 break-words">
                  {saved.webhook_enabled
                    ? `Enabled · HTTP connection #${saved.http_connection_id ?? "—"} · ${
                        saved.webhook_path || "connection base URL"
                      }`
                    : "Off"}
                </dd>
              </dl>
            ) : (
              <p className="m-0 text-fg-muted">No failure alert settings loaded.</p>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div>
              <label className="flex items-center gap-2">
                <Switch
                  aria-label="Enable failure alerts"
                  checked={form.alertOnFailure}
                  disabled={loading}
                  onChange={(checked) => update("alertOnFailure", checked)}
                />
                <span>Enable failure alerts</span>
              </label>
              <p className="m-0 mt-1 text-xs text-fg-muted">
                Notify only when a formal run fails. Debug, try-run, and dry-run failures never
                send alerts.
              </p>
              {validation.master ? (
                <p role="alert" className="m-0 mt-1 text-xs text-destructive">
                  {validation.master}
                </p>
              ) : null}
            </div>

            <div className="rounded-lg border border-border p-3">
              <label
                htmlFor="failure-alert-sla-seconds"
                className="mb-1 block text-sm font-medium"
              >
                SLA warning threshold (seconds)
              </label>
              <Input
                id="failure-alert-sla-seconds"
                aria-label="SLA warning threshold (seconds)"
                type="text"
                inputMode="numeric"
                value={form.slaSeconds}
                placeholder="Optional, e.g. 300 (5 minutes)"
                disabled={loading}
                onChange={(event) => update("slaSeconds", event.target.value)}
              />
              <p className="m-0 mt-1 text-xs text-fg-muted">
                Optional. {SLA_MIN_SECONDS} seconds (1 minute) to {SLA_MAX_SECONDS} seconds (7
                days). SLA warnings use this task&apos;s Email/Webhook channels and fire once when
                a formal run stays
                active (running or waiting in a rescheduled sensor) longer than this threshold,
                without cancelling the run.
              </p>
              {slaPreview ? (
                <p className="m-0 mt-1 text-xs text-fg-secondary">
                  Fires after {slaPreview}
                  {slaPreview === `${form.slaSeconds.trim()} seconds`
                    ? ""
                    : ` (${form.slaSeconds.trim()} seconds)`}{" "}
                  of active run time.
                </p>
              ) : null}
              {errorText(validation.slaSeconds)}
            </div>

            <div className="rounded-lg border border-border p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm font-medium">Email</span>
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    aria-label="Email alerts enabled"
                    checked={form.emailEnabled}
                    disabled={emailDisabled}
                    onChange={(checked) => update("emailEnabled", checked)}
                  />
                  <span>Enable email</span>
                </label>
              </div>
              <div className="flex flex-col gap-3">
                <div>
                  <label htmlFor="failure-alert-smtp" className="mb-1 block text-xs text-fg-secondary">
                    SMTP connection
                  </label>
                  <Select<string>
                    id="failure-alert-smtp"
                    aria-label="SMTP connection"
                    value={form.smtpConnectionId}
                    options={smtpOptions}
                    placeholder="Select SMTP connection"
                    allowClear
                    showSearch
                    loading={connections.smtpLoading}
                    disabled={emailDisabled}
                    onChange={(value) =>
                      update("smtpConnectionId", typeof value === "string" ? value : "")
                    }
                    style={{ width: "100%" }}
                  />
                  {!loading && connections.smtpFailed ? (
                    <p role="alert" className="m-0 mt-1 text-xs text-destructive">
                      SMTP connections could not be loaded.
                    </p>
                  ) : null}
                  {validation.smtpConnection ? (
                    <p role="alert" className="m-0 mt-1 text-xs text-destructive">
                      {validation.smtpConnection}
                    </p>
                  ) : null}
                </div>
                <div>
                  <label htmlFor="failure-alert-to" className="mb-1 block text-xs text-fg-secondary">
                    To
                  </label>
                  <Input
                    id="failure-alert-to"
                    aria-label="Email To"
                    value={form.emailTo}
                    placeholder="ops@example.com, oncall@example.com"
                    disabled={emailDisabled}
                    onChange={(event) => update("emailTo", event.target.value)}
                  />
                  {errorText(validation.emailTo)}
                </div>
                <div>
                  <label htmlFor="failure-alert-cc" className="mb-1 block text-xs text-fg-secondary">
                    Cc
                  </label>
                  <Input
                    id="failure-alert-cc"
                    aria-label="Email Cc"
                    value={form.emailCc}
                    placeholder="Optional"
                    disabled={emailDisabled}
                    onChange={(event) => update("emailCc", event.target.value)}
                  />
                  {errorText(validation.emailCc)}
                </div>
                <div>
                  <label htmlFor="failure-alert-bcc" className="mb-1 block text-xs text-fg-secondary">
                    Bcc
                  </label>
                  <Input
                    id="failure-alert-bcc"
                    aria-label="Email Bcc"
                    value={form.emailBcc}
                    placeholder="Optional"
                    disabled={emailDisabled}
                    onChange={(event) => update("emailBcc", event.target.value)}
                  />
                  {errorText(validation.emailBcc)}
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-border p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm font-medium">Webhook</span>
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    aria-label="Webhook alerts enabled"
                    checked={form.webhookEnabled}
                    disabled={webhookDisabled}
                    onChange={(checked) => update("webhookEnabled", checked)}
                  />
                  <span>Enable webhook</span>
                </label>
              </div>
              <div className="flex flex-col gap-3">
                <div>
                  <label htmlFor="failure-alert-http" className="mb-1 block text-xs text-fg-secondary">
                    HTTP connection
                  </label>
                  <Select<string>
                    id="failure-alert-http"
                    aria-label="HTTP connection"
                    value={form.httpConnectionId}
                    options={httpOptions}
                    placeholder="Select HTTP connection"
                    allowClear
                    showSearch
                    loading={connections.httpLoading}
                    disabled={webhookDisabled}
                    onChange={(value) =>
                      update("httpConnectionId", typeof value === "string" ? value : "")
                    }
                    style={{ width: "100%" }}
                  />
                  {!loading && connections.httpFailed ? (
                    <p role="alert" className="m-0 mt-1 text-xs text-destructive">
                      HTTP connections could not be loaded.
                    </p>
                  ) : null}
                  {validation.httpConnection ? (
                    <p role="alert" className="m-0 mt-1 text-xs text-destructive">
                      {validation.httpConnection}
                    </p>
                  ) : null}
                </div>
                <div>
                  <label htmlFor="failure-alert-path" className="mb-1 block text-xs text-fg-secondary">
                    Webhook path
                  </label>
                  <Input
                    id="failure-alert-path"
                    aria-label="Webhook path"
                    value={form.webhookPath}
                    placeholder="/webhooks/taskops (optional)"
                    disabled={webhookDisabled}
                    onChange={(event) => update("webhookPath", event.target.value)}
                  />
                  <p className="m-0 mt-1 text-xs text-fg-muted">
                    Optional relative path appended to the HTTP connection base URL (a leading
                    slash is ignored). Hosts are never overridden.
                  </p>
                  {errorText(validation.webhookPath)}
                </div>
              </div>
            </div>

            {testResult ? (
              <div
                data-testid="failure-alert-test-results"
                role="status"
                className="flex flex-col gap-1 rounded-lg border border-border bg-surface-2/60 p-3 text-xs"
              >
                <p
                  data-testid="failure-alert-email-result"
                  className={testResult.email.ok ? "m-0 text-emerald-700" : "m-0 text-destructive"}
                >
                  {channelStatusLabel(testResult.email, "Email")}
                </p>
                <p
                  data-testid="failure-alert-webhook-result"
                  className={testResult.webhook.ok ? "m-0 text-emerald-700" : "m-0 text-destructive"}
                >
                  {channelStatusLabel(testResult.webhook, "Webhook")}
                </p>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="primary"
                loading={saving}
                disabled={loading || !dirty || hasErrors || testing}
                onClick={() => void save()}
              >
                Save
              </Button>
              <Button
                loading={testing}
                disabled={loading || hasErrors || saving}
                onClick={() => void sendTest()}
              >
                Send Test Alert
              </Button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
