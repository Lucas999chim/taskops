"use client";

import { useEffect, useRef } from "react";
import type { Edge } from "@xyflow/react";
import { X } from "lucide-react";
import { OperatorConfigForm } from "@/components/OperatorConfigForm";
import type { EnvRow } from "@/components/operators/EnvVarsEditor";
import { Typography } from "@/components/ui/kit";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import type { NodeValidationIssue, OperatorConfig } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import type { OperatorCatalogEntry, OperatorCatalogStatus } from "@/lib/operatorCatalog";
import { buildPlaceholderCatalog } from "@/lib/placeholderCatalog";
import type { InputField, TaskVariable } from "@/lib/runInputs";
import type { VariableRow } from "@/lib/variables";
import { pointerIsOver, scrollableField, type VersionRow } from "./designHelpers";

export function DesignInspectorPanel({
  inspectorOpen,
  onClose,
  viewingRow,
  selected,
  selectedEntry,
  nodes,
  edges,
  variables,
  centralizedVariables,
  canLoadVariables,
  connections,
  operatorCatalogStatus,
  workdirRoot,
  onChange,
  onDisplayName,
  onTriggerRule,
  onDescription,
  onDelete,
  onInputsChange,
  onVariablesChange,
  onOpenGuide,
  onTryRun,
  trying,
  tryHint,
  readOnly,
  validationIssues,
  validationTriggered,
  focusField,
  envDraftRows,
  onEnvDraftRowsChange,
}: {
  inspectorOpen: boolean;
  onClose: () => void;
  viewingRow: VersionRow | null;
  selected: OperatorFlowNode | null;
  selectedEntry: OperatorCatalogEntry | null;
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
  centralizedVariables: VariableRow[];
  canLoadVariables: boolean;
  connections: ConnectionLists;
  operatorCatalogStatus: OperatorCatalogStatus;
  workdirRoot: string | null;
  onChange: (config: OperatorConfig, passOutput: boolean) => void;
  onDisplayName: (displayName: string) => void;
  onTriggerRule: (triggerRule: OperatorFlowNode["data"]["triggerRule"]) => void;
  onDescription: (description: string) => void;
  onDelete: () => void;
  onInputsChange: (inputs: InputField[]) => void;
  onVariablesChange: (next: TaskVariable[]) => void;
  onOpenGuide: Parameters<typeof OperatorConfigForm>[0]["onOpenGuide"];
  onTryRun: (() => void) | undefined;
  trying: boolean;
  tryHint: string;
  readOnly: boolean;
  validationIssues: NodeValidationIssue[];
  validationTriggered: boolean;
  focusField: { nodeId: string; field: string; token: number } | null;
  envDraftRows: EnvRow[] | undefined;
  onEnvDraftRowsChange: (nodeId: string, nextRows: EnvRow[]) => void;
}) {
  const sidebarRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    // Capture on window runs before the canvas wheel listener. A wheel whose
    // pointer is over the sidebar must not reach that zoom, including when the
    // hit target is an editable field. The expanded editor layer is portaled
    // above the sidebar and keeps its own wheel.
    const onWheel = (event: WheelEvent) => {
      if (!pointerIsOver(sidebar, event)) return;
      const target = event.target instanceof Node ? event.target : null;
      const element =
        target instanceof Element ? target : target instanceof Text ? target.parentElement : null;
      if (
        element &&
        !sidebar.contains(element) &&
        (element.closest("[data-source-editor-layer]") ||
          element.closest("[data-operator-guide-drawer]"))
      ) {
        return;
      }
      const field = scrollableField(event.target, sidebar, event);
      event.stopPropagation();
      if (field) return;
      event.preventDefault();
      sidebar.scrollTop += event.deltaY;
      sidebar.scrollLeft += event.deltaX;
    };
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => window.removeEventListener("wheel", onWheel, { capture: true });
  }, []);

  return (
    <aside
      id="design-inspector"
      ref={sidebarRef}
      aria-label="Node inspector"
      className={`design-inspector${inspectorOpen ? " is-open" : ""}`}
    >
      <div className="design-inspector__mobile-header">
        <span className="design-inspector__mobile-title">Inspector</span>
        <button
          type="button"
          className="design-inspector__close"
          aria-label="Close inspector"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </div>
      {viewingRow ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          {`v${viewingRow.version} is read-only. Use Back to Draft in the banner to edit.`}
        </Typography.Paragraph>
      ) : null}
      {selected ? (
        <OperatorConfigForm
          key={selected.id}
          node={selected}
          nodes={nodes}
          edges={edges}
          catalog={buildPlaceholderCatalog({
            nodeId: selected.id,
            nodes,
            edges,
            variables,
            centralizedVariables: canLoadVariables ? centralizedVariables : [],
          })}
          connections={connections}
          operatorEntry={selectedEntry}
          operatorCatalogStatus={operatorCatalogStatus}
          onChange={onChange}
          onDisplayName={onDisplayName}
          onTriggerRule={onTriggerRule}
          workdirRoot={workdirRoot}
          downstream={edges
            .filter((edge) => edge.source === selected.id)
            .map((edge) => {
              const target = nodes.find((item) => item.id === edge.target);
              return {
                id: edge.target,
                label:
                  target?.data.displayName?.trim() ||
                  target?.data.operator ||
                  "downstream",
              };
            })}
          onDescription={onDescription}
          onDelete={onDelete}
          variables={variables}
          onInputsChange={onInputsChange}
          onVariablesChange={onVariablesChange}
          onOpenGuide={onOpenGuide}
          onTryRun={onTryRun}
          trying={trying}
          tryHint={tryHint}
          readOnly={readOnly}
          validationIssues={validationIssues}
          validationTriggered={validationTriggered}
          focusField={focusField}
          envDraftRows={envDraftRows}
          onEnvDraftRowsChange={onEnvDraftRowsChange}
        />
      ) : (
        <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
          {viewingRow
            ? "Select a node to view its configuration."
            : "Select a node to edit its configuration. Add an operator from the left Operator Palette."}
        </Typography.Paragraph>
      )}
    </aside>
  );
}
