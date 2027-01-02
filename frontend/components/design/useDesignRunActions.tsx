"use client";

import { useState } from "react";
import type { Edge } from "@xyflow/react";
import { FollowUp } from "@/components/FollowUp";
import type { useRunInputsModal } from "@/components/RunInputsForm";
import type { App } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { parseDefinition, serializeDefinition } from "@/lib/dagDefinition";
import { definitionFromFlow, type OperatorFlowNode } from "@/lib/dagFlow";
import { startFields, type TaskVariable } from "@/lib/runInputs";
import {
  explain,
  liveVersionId,
  runsCurrentCanvas,
  type VersionChoice,
  type VersionRow,
} from "./designHelpers";

function announceRun(
  message: ReturnType<typeof App.useApp>["message"],
  label: string,
  runId: number | null,
  note?: string,
) {
  if (runId === null) {
    message.success(note ? `${label} started. ${note}` : `${label} started`);
    return;
  }
  const lead = note
    ? `${label} ${runId} is on the canvas. ${note}`
    : `${label} ${runId} is on the canvas.`;
  message.success({
    duration: 6,
    content: <FollowUp lead={lead} href={`/runs/${runId}`} label="Open run detail" />,
  });
}

export function useDesignRunActions({
  dagId,
  nodes,
  edges,
  variables,
  versions,
  versionChoice,
  dirty,
  selectedId,
  runWithInputs,
  message,
  blockOnCanvasValidation,
  blockOnNodeValidation,
}: {
  dagId: string;
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
  versions: VersionRow[];
  versionChoice: VersionChoice;
  dirty: boolean;
  selectedId: string | null;
  runWithInputs: ReturnType<typeof useRunInputsModal>["runWithInputs"];
  message: ReturnType<typeof App.useApp>["message"];
  blockOnCanvasValidation: () => boolean;
  blockOnNodeValidation: (node: OperatorFlowNode) => boolean;
}) {
  const [debugging, setDebugging] = useState(false);
  const [drying, setDrying] = useState(false);
  const [trying, setTrying] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [watched, setWatched] = useState<{ dagId: string; runId: number } | null>(null);

  const debugRun = async () => {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && blockOnCanvasValidation()) return;
    const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
    try {
      await runWithInputs({
        fields: startFields(definitionFromFlow(nodes, edges, variables)),
        okText: "Debug",
        submit: (inputs) => {
          setDebugging(true);
          const payload = onCanvas ? { definition, inputs } : { dag_version_id: targetId, inputs };
          return apiFetch(`/dags/${dagId}/debug`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).finally(() => setDebugging(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          announceRun(message, "Debug run", run.id);
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  };

  const dryRun = async () => {
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && blockOnCanvasValidation()) return;
    const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
    try {
      await runWithInputs({
        fields: startFields(definitionFromFlow(nodes, edges, variables)),
        okText: "Dry run",
        submit: (inputs) => {
          setDrying(true);
          const payload = onCanvas ? { definition, inputs } : { dag_version_id: targetId, inputs };
          return apiFetch(`/dags/${dagId}/dry-run`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).finally(() => setDrying(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          announceRun(message, "Dry run", run.id, "Operators were not executed.");
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  };

  const runPublished = async (row: VersionRow | null) => {
    if (!row) {
      message.error("Publish a version before a formal run");
      return;
    }
    if (dirty) {
      message.error("Save the draft before running a published version");
      return;
    }
    try {
      const definition = parseDefinition(row.definition);
      await runWithInputs({
        fields: startFields(definition),
        okText: "Run",
        submit: (inputs) => {
          setTriggering(true);
          return apiFetch(`/dags/${dagId}/trigger`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ dag_version_id: row.id, inputs }),
          }).finally(() => setTriggering(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          announceRun(message, `Published v${row.version} run`, run.id);
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  };

  const tryRunNode = async () => {
    if (!selectedId) return;
    const node = nodes.find((item) => item.id === selectedId);
    if (!node || node.data.operator === "start") {
      message.warning("The start node cannot be a Try run");
      return;
    }
    const onCanvas = runsCurrentCanvas(dirty, versionChoice);
    const targetId = liveVersionId(versions, versionChoice);
    if (!onCanvas && targetId === null) {
      message.error("This version is archived and cannot be selected");
      return;
    }
    if (onCanvas && blockOnNodeValidation(node)) return;
    const definition = serializeDefinition(definitionFromFlow(nodes, edges, variables));
    try {
      await runWithInputs({
        fields: node.data.inputs ?? [],
        okText: "Try run",
        submit: (inputs) => {
          setTrying(true);
          const payload = onCanvas
            ? { node_id: node.id, definition, inputs }
            : { node_id: node.id, dag_version_id: targetId, inputs };
          return apiFetch(`/dags/${dagId}/try-run`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }).finally(() => setTrying(false));
        },
        onAccepted: (run) => {
          if (run.id !== null) setWatched({ dagId, runId: run.id });
          message.success("Test started. Output opens below the canvas.");
        },
        onError: (body, status) => message.error(explain(body, status)),
      });
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  };

  return {
    debugging,
    drying,
    trying,
    triggering,
    watched,
    setWatched,
    debugRun,
    dryRun,
    runPublished,
    tryRunNode,
  };
}
