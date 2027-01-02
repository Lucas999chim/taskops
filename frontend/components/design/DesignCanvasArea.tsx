"use client";

import type { RefObject } from "react";
import type { Connection, Edge, EdgeChange, NodeChange } from "@xyflow/react";
import { CanvasRunProvider, useCanvasRun } from "@/components/CanvasRunWatch";
import { DesignCanvas, type CanvasHint } from "@/components/DesignCanvas";
import { OperatorPalette } from "@/components/OperatorPalette";
import { CanvasValidationProvider } from "@/components/operators/NodeValidationContext";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import type { NodeValidationIssue } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";

function WatchedCanvas(props: Omit<Parameters<typeof DesignCanvas>[0], "onInspect">) {
  const watched = useCanvasRun();
  return <DesignCanvas {...props} onInspect={(nodeId) => watched?.openNode(nodeId)} />;
}

export function DesignCanvasArea({
  dagId,
  watchedRunId,
  onSelectRun,
  onCloseWatch,
  issuesByNode,
  validationTriggered,
  connections,
  readOnly,
  workCount,
  operatorEntries,
  onAddOperator,
  canvasRef,
  loading,
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onQuickAdd,
  onAddAt,
  onDropOperator,
  quickAddToken,
  onAutoLayout,
  onUndo,
  onRedo,
  onRegisterInsertPoint,
  canUndo,
  canRedo,
  onSelect,
  fitToken,
  hint,
}: {
  dagId: string;
  watchedRunId: number | null;
  onSelectRun: (runId: number) => void;
  onCloseWatch: () => void;
  issuesByNode: Map<string, NodeValidationIssue[]>;
  validationTriggered: boolean;
  connections: ConnectionLists;
  readOnly: boolean;
  workCount: number;
  operatorEntries: readonly OperatorCatalogEntry[];
  onAddOperator: (operator: string) => void;
  canvasRef: RefObject<HTMLDivElement | null>;
  loading: boolean;
  nodes: OperatorFlowNode[];
  edges: Edge[];
  onNodesChange: (changes: NodeChange<OperatorFlowNode>[]) => void;
  onEdgesChange: (changes: EdgeChange[]) => void;
  onConnect: (connection: Connection) => void;
  onQuickAdd: (
    operator: string,
    position: { x: number; y: number },
    sourceId: string,
    sourceHandle: string | null,
  ) => void;
  onAddAt: (operator: string, position: { x: number; y: number }) => void;
  onDropOperator: (operator: string, position: { x: number; y: number }) => void;
  quickAddToken: number;
  onAutoLayout: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onRegisterInsertPoint: (getPoint: () => { x: number; y: number }) => void;
  canUndo: boolean;
  canRedo: boolean;
  onSelect: (nodeId: string | null) => void;
  fitToken: number;
  hint: CanvasHint | null;
}) {
  return (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        minHeight: 0,
        position: "relative",
        overflow: "visible",
      }}
    >
      <CanvasRunProvider
        key={watchedRunId ?? "none"}
        dagId={Number(dagId)}
        runId={watchedRunId}
        onSelectRun={onSelectRun}
        onClose={onCloseWatch}
      >
        <CanvasValidationProvider
          issuesByNode={issuesByNode}
          validationTriggered={validationTriggered}
          connections={connections}
          showIssues={!readOnly}
        >
          <div className="design-canvas-row">
            <OperatorPalette
              readOnly={readOnly}
              nodeCount={workCount}
              entries={operatorEntries}
              onAdd={onAddOperator}
            />
            <div
              ref={canvasRef}
              className="design-canvas"
              data-testid="design-canvas"
              tabIndex={-1}
              style={{ opacity: loading ? 0.6 : 1, minWidth: 0 }}
            >
              <WatchedCanvas
                nodes={nodes}
                edges={edges}
                operatorEntries={operatorEntries}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                onQuickAdd={onQuickAdd}
                onAddAt={onAddAt}
                onDropOperator={onDropOperator}
                quickAddToken={quickAddToken}
                onAutoLayout={onAutoLayout}
                onUndo={onUndo}
                onRedo={onRedo}
                onRegisterInsertPoint={onRegisterInsertPoint}
                canUndo={canUndo}
                canRedo={canRedo}
                onSelect={onSelect}
                fitToken={fitToken}
                hint={hint}
                readOnly={readOnly}
              />
            </div>
          </div>
        </CanvasValidationProvider>
      </CanvasRunProvider>
    </div>
  );
}
