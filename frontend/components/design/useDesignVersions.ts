"use client";

import { useState } from "react";
import type { Edge } from "@xyflow/react";
import type { useDesignLease } from "@/components/DesignLease";
import type { App } from "@/components/ui/kit";
import { activeVersionOption, defaultRunVersion, parseNextVersion } from "@/lib/activeVersion";
import { apiFetch } from "@/lib/api";
import {
  envDefinitionError,
  retryDefinitionError,
  serializeDefinition,
  timeoutDefinitionError,
  type NodeValidationIssue,
} from "@/lib/dagDefinition";
import { canvasSignature, definitionFromFlow, type OperatorFlowNode } from "@/lib/dagFlow";
import type { TaskVariable } from "@/lib/runInputs";
import {
  CANVAS_VERSION,
  explain,
  liveVersionId,
  parseVersionRows,
  type PublishNotice,
  type VersionChoice,
  type VersionRow,
} from "./designHelpers";

export function useDesignVersions({
  dagId,
  nodes,
  edges,
  variables,
  archivedView,
  draftSignature,
  draftDefinitionRef,
  versionChoiceRef,
  lease,
  editingBlocked,
  applyDefinition,
  setVersions,
  setVersion,
  setNextVersion,
  setVersionChoice,
  setSavedSignature,
  setDraftSignature,
  setSelectedId,
  closeEditBatch,
  resetHistory,
  orderedEnvDraftIssues,
  locateFirstIssue,
  blockOnCanvasValidation,
  load,
  message,
  onTaskUpdated,
}: {
  dagId: string;
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
  archivedView: boolean;
  draftSignature: string;
  draftDefinitionRef: React.RefObject<unknown>;
  versionChoiceRef: React.RefObject<VersionChoice>;
  lease: ReturnType<typeof useDesignLease>;
  editingBlocked: () => boolean;
  applyDefinition: (definition: unknown) => void;
  setVersions: React.Dispatch<React.SetStateAction<VersionRow[]>>;
  setVersion: React.Dispatch<React.SetStateAction<number | null>>;
  setNextVersion: React.Dispatch<React.SetStateAction<number | null>>;
  setVersionChoice: React.Dispatch<React.SetStateAction<VersionChoice>>;
  setSavedSignature: React.Dispatch<React.SetStateAction<string>>;
  setDraftSignature: React.Dispatch<React.SetStateAction<string>>;
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>;
  closeEditBatch: () => void;
  resetHistory: () => void;
  orderedEnvDraftIssues: () => NodeValidationIssue[];
  locateFirstIssue: (issues: readonly NodeValidationIssue[], fallbackProblem?: string | null) => boolean;
  blockOnCanvasValidation: () => boolean;
  load: () => Promise<boolean>;
  message: ReturnType<typeof App.useApp>["message"];
  onTaskUpdated?: () => void;
}) {
  const [publishing, setPublishing] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [publishSetActive, setPublishSetActive] = useState(true);
  const [activatingId, setActivatingId] = useState<number | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [archivingId, setArchivingId] = useState<number | null>(null);
  const [publishNotice, setPublishNotice] = useState<PublishNotice | null | false>(false);

  const backToDraft = () => {
    closeEditBatch();
    setVersionChoice(CANVAS_VERSION);
    applyDefinition(draftDefinitionRef.current);
    setSavedSignature(draftSignature);
    resetHistory();
  };

  const restoreVersionToDraft = (row: VersionRow) => {
    if (!lease.editable) return;
    closeEditBatch();
    setVersionChoice(CANVAS_VERSION);
    applyDefinition(row.definition);
    setSavedSignature(draftSignature);
    setSelectedId(null);
    resetHistory();
    message.success(`v${row.version} copied to the draft. Save the draft to keep it.`);
  };

  const archiveVersion = async (row: VersionRow) => {
    setArchivingId(row.id);
    try {
      const response = await lease.fetch(`/dags/${dagId}/versions/${row.id}/archive`, {
        method: "POST",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const listed = await apiFetch(`/dags/${dagId}/versions`);
      const listedBody: unknown = await listed.json().catch(() => null);
      if (!listed.ok) {
        message.error(explain(listedBody, listed.status));
        return;
      }
      const rows = parseVersionRows(listedBody);
      if (!rows) {
        message.error(explain(listedBody, listed.status));
        return;
      }
      const activeRow = activeVersionOption(rows);
      const fallback = defaultRunVersion(rows);
      setVersions(rows);
      setVersion(activeRow ? activeRow.version : null);
      const choice = versionChoiceRef.current;
      if (choice !== CANVAS_VERSION && liveVersionId(rows, choice) === null) {
        setVersionChoice(fallback ? fallback.id : CANVAS_VERSION);
        applyDefinition(fallback?.definition);
      }
      message.success(`Archived v${row.version}`);
      onTaskUpdated?.();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setArchivingId(null);
    }
  };

  const saveDraft = async (): Promise<boolean> => {
    if (editingBlocked()) return false;
    setSavingDraft(true);
    try {
      const envDraftIssues = orderedEnvDraftIssues();
      if (envDraftIssues.length > 0) {
        locateFirstIssue(envDraftIssues);
        return false;
      }
      const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
      const timeoutProblem = timeoutDefinitionError(definition);
      if (timeoutProblem) {
        message.error(timeoutProblem);
        return false;
      }
      const retryProblem = retryDefinitionError(definition);
      if (retryProblem) {
        message.error(retryProblem);
        return false;
      }
      const envProblem = envDefinitionError(definition);
      if (envProblem) {
        message.error(envProblem);
        return false;
      }
      const response = await lease.fetch(`/dags/${dagId}/draft`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return false;
      }
      const signature = canvasSignature(nodes, edges, variables);
      draftDefinitionRef.current = definition;
      setSavedSignature(signature);
      setDraftSignature(signature);
      setVersionChoice(CANVAS_VERSION);
      message.success("Draft saved");
      return true;
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setSavingDraft(false);
    }
  };

  const openPublishModal = async () => {
    if (archivedView || publishing) return;
    if (blockOnCanvasValidation()) return;
    setPublishSetActive(true);
    try {
      // Debug, dry-run, and try-run snapshots consume version numbers. Refresh
      // the backend's next_version so the confirmation matches the publish.
      const response = await apiFetch(`/dags/${dagId}`);
      const body: unknown = await response.json().catch(() => null);
      if (response.ok) setNextVersion(parseNextVersion(body));
    } catch {
      // Keep the last known value; the publish response still reports the created version.
    }
    setPublishModalOpen(true);
  };

  const activateVersion = async (row: VersionRow) => {
    setActivatingId(row.id);
    try {
      const response = await apiFetch(`/dags/${dagId}/versions/${row.id}/activate`, {
        method: "POST",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const listed = await apiFetch(`/dags/${dagId}/versions`);
      const listedBody: unknown = await listed.json().catch(() => null);
      const rows = parseVersionRows(listedBody);
      if (listed.ok && rows) {
        setVersions(rows);
        const activeRow = activeVersionOption(rows);
        setVersion(activeRow ? activeRow.version : null);
      }
      message.success(`v${row.version} is now the active version`);
      onTaskUpdated?.();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setActivatingId(null);
    }
  };

  const publish = async (setActive = true): Promise<boolean> => {
    if (archivedView) return false;
    if (blockOnCanvasValidation()) return false;
    setPublishing(true);
    try {
      const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
      const response = await lease.fetch(`/dags/${dagId}/versions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ definition, set_active: setActive }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return false;
      }
      const published =
        body && typeof body === "object" && "version" in body && typeof body.version === "number"
          ? body.version
          : null;
      const publishedId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      const publishedActive =
        body !== null &&
        typeof body === "object" &&
        (body as { is_active?: unknown }).is_active === true;
      setPublishNotice(
        published === null
          ? null
          : { version: published, id: publishedId, isActive: publishedActive },
      );
      setPublishModalOpen(false);
      await load();
      onTaskUpdated?.();
      return true;
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
      return false;
    } finally {
      setPublishing(false);
    }
  };

  return {
    publishing,
    publishModalOpen,
    setPublishModalOpen,
    publishSetActive,
    setPublishSetActive,
    activatingId,
    savingDraft,
    archivingId,
    publishNotice,
    setPublishNotice,
    backToDraft,
    restoreVersionToDraft,
    archiveVersion,
    saveDraft,
    openPublishModal,
    activateVersion,
    publish,
  };
}
