"use client";

import { useCallback, useEffect, useState } from "react";

import { useSession } from "@/components/SessionGate";
import { App, Button, Checkbox, Input, Modal, Typography } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  DEFAULT_SCHEDULER_MAINTENANCE,
  SCHEDULER_REASON_MAX_CHARS,
  formatPausedAt,
  readSchedulerMaintenance,
  schedulerMaintenanceMessage,
  type SchedulerMaintenanceState,
} from "@/lib/systemSettings";

function explainBody(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${status})`;
}

async function explain(response: Response): Promise<string> {
  return explainBody(await response.json().catch(() => null), response.status);
}

export function SchedulerMaintenanceCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { message } = App.useApp();
  const { refresh } = useSession();
  const [state, setState] = useState<SchedulerMaintenanceState>(DEFAULT_SCHEDULER_MAINTENANCE);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [blockManual, setBlockManual] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [skipMissed, setSkipMissed] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/admin/settings/scheduler");
      if (!response.ok) {
        setReady(false);
        setError(await explain(response));
        return;
      }
      const parsed = readSchedulerMaintenance(await response.json().catch(() => null));
      if (!parsed) {
        setReady(false);
        setError("The server returned an unexpected scheduler setting");
        return;
      }
      setState(parsed);
      setSkipMissed(true);
      setReady(true);
    } catch (cause: unknown) {
      setReady(false);
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function applyPause() {
    if (saving) return;
    setSaving(true);
    try {
      const response = await apiFetch("/admin/settings/scheduler", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paused: true,
          reason: reason.trim(),
          block_manual_triggers: blockManual,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explainBody(body, response.status));
        return;
      }
      const next = readSchedulerMaintenance(body);
      if (next) setState(next);
      setError(null);
      setReason("");
      setBlockManual(false);
      setConfirmOpen(false);
      setSkipMissed(true);
      message.success(schedulerMaintenanceMessage(true));
      if (refresh) await refresh();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function toggleBlockManualWhilePaused(nextBlock: boolean) {
    if (saving || !state.paused) return;
    setSaving(true);
    try {
      const response = await apiFetch("/admin/settings/scheduler", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paused: true,
          reason: state.reason,
          block_manual_triggers: nextBlock,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explainBody(body, response.status));
        return;
      }
      const next = readSchedulerMaintenance(body);
      if (next) setState(next);
      setError(null);
      message.success(nextBlock ? "Manual triggers blocked" : "Manual triggers allowed");
      if (refresh) await refresh();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  async function resume() {
    if (saving) return;
    setSaving(true);
    try {
      const response = await apiFetch("/admin/settings/scheduler", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paused: false, skip_missed_on_resume: skipMissed }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explainBody(body, response.status));
        return;
      }
      const next = readSchedulerMaintenance(body);
      setState(next ?? DEFAULT_SCHEDULER_MAINTENANCE);
      setError(null);
      setBlockManual(false);
      setSkipMissed(true);
      message.success(schedulerMaintenanceMessage(false));
      if (refresh) await refresh();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSaving(false);
    }
  }

  const paused = state.paused;
  const pausedAt = formatPausedAt(state.paused_at);
  const reasonText = reason.trim();

  return (
    <section
      data-testid="scheduler-maintenance-card"
      className={cn(
        "p-4",
        !embedded && "rounded-lg border border-border bg-card",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Typography.Title level={3} className="m-0 text-base">
              Pause scheduled runs
            </Typography.Title>
            <span
              data-testid="scheduler-maintenance-status"
              className={
                paused
                  ? "inline-flex h-5 items-center rounded-full border border-amber-300 bg-amber-50 px-2 text-[11px] font-semibold text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300"
                  : "inline-flex h-5 items-center rounded-full border border-border bg-surface-2 px-2 text-[11px] font-semibold text-fg-secondary"
              }
            >
              {loading && !ready ? "Loading…" : paused ? "Paused" : "Active"}
            </span>
          </div>
          <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-sm">
            Pause scheduled task fires during upgrades, database maintenance, or DR cutovers.
            Running runs finish normally. Manual triggers stay available unless you block them
            below.
          </Typography.Paragraph>
          {paused ? (
            <div
              data-testid="scheduler-maintenance-details"
              className="mt-2 flex flex-col gap-0.5 text-xs text-fg-secondary"
            >
              <span>
                <span className="font-medium text-foreground">Manual triggers:</span>{" "}
                {state.block_manual_triggers ? "Blocked" : "Allowed"}
              </span>
              {state.reason ? (
                <span>
                  <span className="font-medium text-foreground">Reason:</span> {state.reason}
                </span>
              ) : null}
              {state.paused_by ? (
                <span>
                  <span className="font-medium text-foreground">Paused by:</span>{" "}
                  {state.paused_by}
                </span>
              ) : null}
              {pausedAt ? (
                <span>
                  <span className="font-medium text-foreground">Paused at:</span> {pausedAt}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        {paused ? (
          <div className="flex w-full flex-col gap-3 sm:w-auto sm:items-end">
            <Checkbox
              aria-label="Skip missed schedules on resume"
              checked={skipMissed}
              disabled={saving}
              onChange={(event) => setSkipMissed(event.target.checked)}
            >
              Skip missed schedules on resume
            </Checkbox>
            <Button
              type="primary"
              loading={saving}
              disabled={!ready || saving}
              onClick={() => void resume()}
            >
              Resume schedules
            </Button>
          </div>
        ) : null}
      </div>

      {!paused ? (
        <div className="mt-3 flex flex-col gap-2">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[220px] flex-1 flex-col gap-1 text-xs text-fg-secondary">
              Reason (optional)
              <Input
                aria-label="Maintenance reason"
                maxLength={SCHEDULER_REASON_MAX_CHARS}
                placeholder="For example: Database upgrade"
                value={reason}
                disabled={saving}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
            <span className="pb-2 text-xs tabular-nums text-fg-muted">
              {reason.length}/{SCHEDULER_REASON_MAX_CHARS}
            </span>
            <Button
              danger
              loading={saving}
              disabled={!ready || saving}
              onClick={() => setConfirmOpen(true)}
            >
              Pause scheduled runs
            </Button>
          </div>
          <Checkbox
            aria-label="Also block manual triggers"
            checked={blockManual}
            disabled={saving || !ready}
            onChange={(event) => setBlockManual(event.target.checked)}
          >
            Also block manual triggers
          </Checkbox>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          <Checkbox
            aria-label="Also block manual triggers"
            checked={state.block_manual_triggers}
            disabled={saving || !ready}
            onChange={(event) => void toggleBlockManualWhilePaused(event.target.checked)}
          >
            Also block manual triggers
          </Checkbox>
          <Typography.Paragraph type="secondary" className="m-0 text-xs">
            {skipMissed
              ? "Schedule cursors move to the resume time so windows missed during maintenance are not queued."
              : "Tasks with catch-up enabled will queue the runs they missed during maintenance when the scheduler resumes."}
          </Typography.Paragraph>
        </div>
      )}

      {error ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Typography.Text type="danger" className="text-xs">
            {error}
          </Typography.Text>
          {!ready ? (
            <Button size="small" loading={loading} onClick={() => void load()}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      <Modal
        title="Pause scheduled runs?"
        open={confirmOpen}
        okText="Pause scheduled runs"
        cancelText="Cancel"
        confirmLoading={saving}
        okButtonProps={{ danger: true }}
        onCancel={() => {
          if (!saving) setConfirmOpen(false);
        }}
        onOk={() => void applyPause()}
        destroyOnHidden
      >
        <div className="flex flex-col gap-2 text-sm">
          <span>
            New scheduled fires stop immediately on every replica. Runs already in progress finish
            normally.{" "}
            {blockManual
              ? "Manual triggers will also be blocked until you resume (debug, dry-run, and try-run stay available)."
              : "Manual triggers will continue to work."}
          </span>
          <span>
            Scheduled windows that pass during maintenance wait until you resume, where you choose
            whether to skip them or catch up.
          </span>
          {reasonText ? (
            <span>
              <span className="font-medium">Reason:</span> {reasonText}
            </span>
          ) : null}
        </div>
      </Modal>
    </section>
  );
}
