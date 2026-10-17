"use client";

import { FollowUp } from "@/components/FollowUp";
import { apiFetch } from "@/lib/api";
import { App, Modal, Select, Typography } from "antd";
import { useEffect, useRef, useState } from "react";

type VersionOption = {
  id: number;
  version: number;
  archived?: boolean;
};

export function useTriggerRun(onTriggered: () => void | Promise<void>) {
  const { message } = App.useApp();
  const onTriggeredRef = useRef(onTriggered);
  useEffect(() => {
    onTriggeredRef.current = onTriggered;
  }, [onTriggered]);
  const [triggeringId, setTriggeringId] = useState<number | null>(null);
  const [runTaskId, setRunTaskId] = useState<number | null>(null);
  const [versionOptions, setVersionOptions] = useState<VersionOption[]>([]);
  const [chosenVersionId, setChosenVersionId] = useState<number | null>(null);
  const [versionsLoading, setVersionsLoading] = useState(false);

  async function openRun(taskId: number) {
    if (!Number.isInteger(taskId) || taskId < 1) return;
    setRunTaskId(taskId);
    setVersionOptions([]);
    setChosenVersionId(null);
    setVersionsLoading(true);
    try {
      const response = await apiFetch(`/dags/${taskId}/versions`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        message.error(explain(body, response.status));
        setRunTaskId(null);
        return;
      }
      const options = (body as VersionOption[]).filter(
        (row) => row && typeof row.id === "number" && typeof row.version === "number",
      );
      setVersionOptions(options);
      setChosenVersionId(options.find((row) => row.archived !== true)?.id ?? null);
    } catch (cause: unknown) {
      setRunTaskId(null);
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setVersionsLoading(false);
    }
  }

  async function triggerRun() {
    if (runTaskId === null || chosenVersionId === null) return;
    const taskId = runTaskId;
    setTriggeringId(taskId);
    try {
      const response = await apiFetch(`/dags/${taskId}/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dag_version_id: chosenVersionId }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const runId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (runId === null) {
        message.success("Run triggered");
      } else {
        message.success({
          duration: 6,
          content: <FollowUp lead={`Run ${runId} triggered.`} href={`/runs/${runId}`} label="Open run" />,
        });
      }
      setRunTaskId(null);
      await onTriggeredRef.current();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setTriggeringId(null);
    }
  }

  const modal = (
    <Modal
      title="Choose a version and run"
      open={runTaskId !== null}
      okText="Run"
      cancelText="Cancel"
      confirmLoading={triggeringId !== null}
      okButtonProps={{ disabled: versionsLoading || chosenVersionId === null }}
      onCancel={() => {
        if (triggeringId === null) setRunTaskId(null);
      }}
      onOk={() => void triggerRun()}
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        The default is the latest version that is not archived. Archived versions stay in the list and cannot be selected.
      </Typography.Paragraph>
      {versionsLoading ? (
        <Typography.Text type="secondary">Loading versions</Typography.Text>
      ) : versionOptions.length === 0 ? (
        <Typography.Text type="secondary">No versions available</Typography.Text>
      ) : (
        <Select
          aria-label="Version"
          style={{ width: "100%" }}
          value={chosenVersionId ?? undefined}
          onChange={(value: number) => {
            const row = versionOptions.find((item) => item.id === value);
            if (!row || row.archived) return;
            setChosenVersionId(value);
          }}
          options={versionOptions.map((row) => ({
            value: row.id,
            label: row.archived ? `v${row.version} · Archived` : `v${row.version}`,
            disabled: row.archived === true,
          }))}
        />
      )}
    </Modal>
  );

  return { openRun, triggeringId, modal };
}

function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") {
    if (detail === "empty graph cannot be published" || detail === "empty graph") {
      return "An empty graph cannot be published";
    }
    if (detail === "version is archived") return "This version is archived and cannot be selected";
    if (detail === "version not found") return "Version not found";
    return detail;
  }
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown; holder?: { run_id?: unknown; status?: unknown } };
    const holder = record.holder;
    if (holder && typeof holder.run_id === "number") {
      const held = typeof holder.status === "string" ? ` (${holder.status})` : "";
      return `Concurrency limit reached. Run ${holder.run_id}${held} is still active, so this trigger was rejected.`;
    }
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
