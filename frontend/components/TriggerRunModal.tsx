"use client";

import { FollowUp } from "@/components/FollowUp";
import { RunInputsForm } from "@/components/RunInputsForm";
import {
  defaultRunVersion,
  parseVersionOptions,
  versionOptionLabel,
  type VersionOption,
} from "@/lib/activeVersion";
import { apiFetch } from "@/lib/api";
import {
  fieldErrorsFrom,
  readSchemaFields,
  seedInputValues,
  toSubmission,
  type InputField,
  type InputFieldErrors,
  type InputFormValues,
} from "@/lib/runInputs";
import { App, Modal, Select, Typography } from "@/components/ui/kit";
import { useEffect, useRef, useState } from "react";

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
  const [canSelectVersion, setCanSelectVersion] = useState(false);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [draft, setDraft] = useState<{
    key: string;
    values: InputFormValues;
    errors: InputFieldErrors;
  }>({ key: "", values: {}, errors: {} });
  const schema = useInputSchema(runTaskId, chosenVersionId);
  const formKey = runTaskId !== null && chosenVersionId !== null ? `${runTaskId}:${chosenVersionId}` : "";
  const values = seedInputValues(schema.fields, draft, formKey);
  const inputErrors = draft.key === formKey ? draft.errors : {};

  async function openRun(taskId: number) {
    if (!Number.isInteger(taskId) || taskId < 1) return;
    setDraft({ key: "", values: {}, errors: {} });
    setRunTaskId(taskId);
    setVersionOptions([]);
    setChosenVersionId(null);
    setCanSelectVersion(false);
    setVersionsLoading(true);
    try {
      const [response, taskResponse] = await Promise.all([
        apiFetch(`/dags/${taskId}/versions`),
        apiFetch(`/dags/${taskId}`),
      ]);
      const [body, taskBody]: [unknown, unknown] = await Promise.all([
        response.json().catch(() => null),
        taskResponse.json().catch(() => null),
      ]);
      if (!response.ok || !Array.isArray(body)) {
        message.error(explain(body, response.status));
        setRunTaskId(null);
        return;
      }
      const options = parseVersionOptions(body);
      const canSelect =
        taskResponse.ok &&
        taskBody !== null &&
        typeof taskBody === "object" &&
        (taskBody as { can_select_version?: unknown }).can_select_version === true;
      setCanSelectVersion(canSelect);
      setVersionOptions(options);
      setChosenVersionId(defaultRunVersion(options)?.id ?? null);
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
      const inputs = await toSubmission(schema.fields, values);
      const payload = canSelectVersion
        ? { dag_version_id: chosenVersionId, inputs }
        : { inputs };
      const response = await apiFetch(`/dags/${taskId}/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body: unknown = await response.json().catch(() => null);
      const rejected = response.status === 422 ? fieldErrorsFrom(body) : null;
      if (rejected) {
        setDraft({ key: formKey, values, errors: rejected });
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
      okButtonProps={{
        disabled: versionsLoading || schema.loading || schema.error !== null || chosenVersionId === null,
      }}
      onCancel={() => {
        if (triggeringId === null) setRunTaskId(null);
      }}
      onOk={() => void triggerRun()}
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
        {canSelectVersion
          ? "The default is the active version. Archived versions stay in the list and cannot be selected."
          : "Runners always execute the active version. The version is chosen by an admin or editor."}
      </Typography.Paragraph>
      {versionsLoading ? (
        <Typography.Text type="secondary">Loading versions</Typography.Text>
      ) : versionOptions.length === 0 ? (
        <Typography.Text type="secondary">No versions available</Typography.Text>
      ) : !canSelectVersion ? (
        <span
          data-testid="active-version-badge"
          className="inline-flex items-center rounded-full border border-border bg-surface-2 px-2 py-0.5 text-xs font-medium text-fg-secondary"
        >
          Active version · v
          {versionOptions.find((row) => row.id === chosenVersionId)?.version ?? "?"}
        </span>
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
            label: versionOptionLabel(row),
            disabled: row.archived === true,
          }))}
        />
      )}
      {schema.error ? (
        <Typography.Paragraph type="danger" style={{ marginBottom: 0 }}>
          {schema.error}
        </Typography.Paragraph>
      ) : null}
      {schema.fields.length > 0 ? (
        <RunInputsForm
          fields={schema.fields}
          values={values}
          errors={inputErrors}
          onChange={(next) => setDraft({ key: formKey, values: next, errors: inputErrors })}
        />
      ) : null}
    </Modal>
  );

  return { openRun, triggeringId, modal };
}

function useInputSchema(taskId: number | null, versionId: number | null): {
  fields: InputField[];
  loading: boolean;
  error: string | null;
} {
  const key = taskId !== null && versionId !== null ? `${taskId}:${versionId}` : "";
  const [loaded, setLoaded] = useState<{
    key: string;
    fields: InputField[];
    error: string | null;
  }>({ key: "", fields: [], error: null });
  useEffect(() => {
    if (taskId === null || versionId === null) return;
    const requestKey = `${taskId}:${versionId}`;
    let cancelled = false;
    void apiFetch(`/dags/${taskId}/input-schema?dag_version_id=${versionId}`)
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok) {
          setLoaded({ key: requestKey, fields: [], error: explain(body, response.status) });
          return;
        }
        setLoaded({ key: requestKey, fields: readSchemaFields(body), error: null });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setLoaded({
          key: requestKey,
          fields: [],
          error: cause instanceof Error ? cause.message : "Request failed",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, versionId]);
  if (loaded.key !== key) {
    return { fields: [], loading: key !== "", error: null };
  }
  return { fields: loaded.fields, loading: false, error: loaded.error };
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
