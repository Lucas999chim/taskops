"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Background,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
  type Connection,
  type Edge,
  type FinalConnectionState,
  type OnEdgesChange,
  type OnNodesChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  CornerDownLeft,
  LayoutDashboard,
  Minus,
  Plus,
  Redo2,
  Save,
  Undo2,
} from "lucide-react";
import { OperatorNode } from "@/components/OperatorNode";
import { EdgeUiContext, OperatorEdge } from "@/components/OperatorEdge";
import { canConnect, type OperatorFlowNode } from "@/lib/dagFlow";
import { OPERATORS, operatorLabel, type OperatorName } from "@/lib/dagDefinition";
import { operatorAccent } from "@/lib/operatorVisuals";

const nodeTypes = { operator: OperatorNode };
const edgeTypes = { operator: OperatorEdge };

export type CanvasHint = {
  title: string;
  steps: readonly string[];
};

export type NodeFocus = {
  id: string;
  seq: number;
};

type CanvasProps = {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  onNodesChange: OnNodesChange<OperatorFlowNode>;
  onEdgesChange: OnEdgesChange;
  onConnect: (connection: Connection) => void;
  onSelect: (nodeId: string | null) => void;
  onInspect?: (nodeId: string) => void;
  onQuickAdd?: (
    operator: OperatorName,
    position: { x: number; y: number },
    sourceId: string,
    sourceHandle: string | null,
  ) => void;
  onAutoLayout: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSaveDraft: () => void;
  canUndo: boolean;
  canRedo: boolean;
  savingDraft?: boolean;
  fitToken: number;
  nodeFocus?: NodeFocus | null;
  hint?: CanvasHint | null;
  readOnly?: boolean;
};

const READABLE_ZOOM = 0.85;
const FOCUS_NODE_WIDTH = 180;
const FOCUS_NODE_HEIGHT = 44;

type QuickAddState = {
  x: number;
  y: number;
  flow: { x: number; y: number };
  sourceId: string;
  sourceHandle: string | null;
};

export function DesignCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}

function CanvasInner({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onSelect,
  onInspect,
  onQuickAdd,
  onAutoLayout,
  onUndo,
  onRedo,
  onSaveDraft,
  canUndo,
  canRedo,
  savingDraft = false,
  fitToken,
  nodeFocus = null,
  hint,
  readOnly = false,
}: CanvasProps) {
  const flow = useReactFlow<OperatorFlowNode>();
  const viewport = useViewport();
  const appliedFocus = useRef<number | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [quickAdd, setQuickAdd] = useState<QuickAddState | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: 0.2 });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [flow, fitToken]);

  useEffect(() => {
    if (!nodeFocus || appliedFocus.current === nodeFocus.seq) return;
    const id = nodeFocus.id;
    const seq = nodeFocus.seq;
    const node = nodes.find((item) => item.id === id);
    if (!node) return;
    const timer = window.setTimeout(() => {
      appliedFocus.current = seq;
      const live = flow.getNode(id);
      const width = positiveSize(live?.measured?.width) ?? FOCUS_NODE_WIDTH;
      const height = positiveSize(live?.measured?.height) ?? FOCUS_NODE_HEIGHT;
      const zoom = flow.getZoom();
      void flow.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
        zoom: zoom < READABLE_ZOOM ? READABLE_ZOOM : zoom,
        duration: 200,
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [flow, nodeFocus, nodes]);

  const deleteEdge = useCallback(
    (edgeId: string) => {
      if (readOnly) return;
      onEdgesChange([{ id: edgeId, type: "remove" }]);
    },
    [onEdgesChange, readOnly],
  );

  const handleConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (readOnly || !onQuickAdd) return;
      if (state.isValid) return;
      const fromNode = state.fromNode;
      const fromHandle = state.fromHandle;
      if (!fromNode || !fromHandle) return;
      const point = eventPoint(event);
      if (!point) return;
      const flowPoint = flow.screenToFlowPosition(point);
      const rect = wrapperRef.current?.getBoundingClientRect();
      setQuickAdd({
        x: rect ? point.x - rect.left : point.x,
        y: rect ? point.y - rect.top : point.y,
        flow: flowPoint,
        sourceId: fromNode.id,
        sourceHandle: fromHandle.id ?? null,
      });
    },
    [flow, onQuickAdd, readOnly],
  );

  return (
    <div className="design-canvas__frame" ref={wrapperRef}>
      <EdgeUiContext.Provider value={{ hoveredEdgeId, readOnly, deleteEdge }}>
      <ReactFlow
        nodes={nodes}
        edges={edges.map((edge) => ({
          ...edge,
          type: edge.type ?? "operator",
          data: withEdgeLabel(edge),
        }))}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={!readOnly}
        nodesConnectable={!readOnly}
        onNodesChange={
          readOnly
            ? (changes) => onNodesChange(changes.filter((change) => change.type === "select"))
            : onNodesChange
        }
        onEdgesChange={
          readOnly
            ? (changes) => onEdgesChange(changes.filter((change) => change.type === "select"))
            : (changes) => {
                const removing = changes.some((change) => change.type === "remove");
                if (removing) setQuickAdd(null);
                onEdgesChange(changes);
              }
        }
        onConnect={readOnly ? () => undefined : onConnect}
        onConnectEnd={handleConnectEnd}
        onEdgeMouseEnter={(_event, edge) => setHoveredEdgeId(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdgeId(null)}
        onNodeClick={(event, node) => {
          setQuickAdd(null);
          onSelect(node.id);
          const target = event.target;
          if (target instanceof Element && target.closest(".react-flow__handle")) return;
          onInspect?.(node.id);
        }}
        onPaneClick={() => {
          setQuickAdd(null);
          onSelect(null);
        }}
        isValidConnection={(connection) =>
          canConnect(nodes, edges, connection.source, connection.target, connection.sourceHandle)
        }
        deleteKeyCode={readOnly ? null : ["Backspace", "Delete"]}
        fitView
        proOptions={{ hideAttribution: false }}
      >
        <Background gap={20} color="var(--border)" />
        <Panel position="bottom-center" className="canvas-toolbar-panel">
          <div className="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
            <button
              type="button"
              className="canvas-tool"
              aria-label="Zoom out"
              title="Zoom out"
              onClick={() => void flow.zoomOut({ duration: 150 })}
            >
              <Minus aria-hidden="true" />
            </button>
            <button
              type="button"
              className="canvas-tool canvas-tool--zoom"
              aria-label="Reset zoom to 100%"
              title="Reset to 100%"
              onClick={() => void flow.zoomTo(1, { duration: 150 })}
            >
              {Math.round(viewport.zoom * 100)}%
            </button>
            <button
              type="button"
              className="canvas-tool"
              aria-label="Zoom in"
              title="Zoom in"
              onClick={() => void flow.zoomIn({ duration: 150 })}
            >
              <Plus aria-hidden="true" />
            </button>
            <span className="canvas-tool-divider" aria-hidden="true" />
            <button
              type="button"
              className="canvas-tool"
              aria-label="Fit view"
              title="Fit view"
              onClick={() => void flow.fitView({ padding: 0.2, duration: 200 })}
            >
              <CornerDownLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              className="canvas-tool"
              aria-label="Auto-layout"
              title="Auto-layout"
              disabled={readOnly}
              onClick={onAutoLayout}
            >
              <LayoutDashboard aria-hidden="true" />
            </button>
            <span className="canvas-tool-divider" aria-hidden="true" />
            <button
              type="button"
              className="canvas-tool"
              aria-label="Undo"
              title="Undo (Ctrl/Cmd+Z)"
              disabled={readOnly || !canUndo}
              onClick={onUndo}
            >
              <Undo2 aria-hidden="true" />
            </button>
            <button
              type="button"
              className="canvas-tool"
              aria-label="Redo"
              title="Redo (Ctrl/Cmd+Shift+Z)"
              disabled={readOnly || !canRedo}
              onClick={onRedo}
            >
              <Redo2 aria-hidden="true" />
            </button>
            <button
              type="button"
              className="canvas-tool"
              aria-label="Save draft"
              title="Save draft (Ctrl/Cmd+S)"
              disabled={readOnly || savingDraft}
              onClick={onSaveDraft}
            >
              <Save aria-hidden="true" />
            </button>
          </div>
        </Panel>
        {hint ? (
          <Panel position="top-left">
            <div className="canvas-hint">
              <p className="canvas-hint__title">{hint.title}</p>
              <ol>
                {hint.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>
          </Panel>
        ) : null}
      </ReactFlow>
      </EdgeUiContext.Provider>
      {quickAdd ? (
        <QuickAddMenu
          state={quickAdd}
          onPick={(operator) => {
            onQuickAdd?.(operator, quickAdd.flow, quickAdd.sourceId, quickAdd.sourceHandle);
            setQuickAdd(null);
          }}
          onClose={() => setQuickAdd(null)}
        />
      ) : null}
    </div>
  );
}

function QuickAddMenu({
  state,
  onPick,
  onClose,
}: {
  state: QuickAddState;
  onPick: (operator: OperatorName) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    function onPointerDown(event: PointerEvent) {
      if (menuRef.current && event.target instanceof Node && !menuRef.current.contains(event.target)) {
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [onClose]);

  return (
    <div
      ref={menuRef}
      className="quick-add-menu"
      role="menu"
      aria-label="Quick add operator"
      style={{ left: state.x, top: state.y }}
    >
      <p className="quick-add-menu__title">Add a step here</p>
      <div className="quick-add-menu__grid">
        {OPERATORS.map((operator) => (
          <button
            key={operator}
            type="button"
            role="menuitem"
            className="quick-add-menu__item"
            onClick={() => onPick(operator)}
          >
            <span
              className="quick-add-menu__swatch"
              style={{ background: operatorAccent(operator) }}
              aria-hidden="true"
            />
            {operatorLabel(operator)}
          </button>
        ))}
      </div>
    </div>
  );
}

function eventPoint(event: MouseEvent | TouchEvent): { x: number; y: number } | null {
  if ("changedTouches" in event) {
    const touch = event.changedTouches[0];
    if (!touch) return null;
    return { x: touch.clientX, y: touch.clientY };
  }
  return { x: event.clientX, y: event.clientY };
}

function positiveSize(value: number | undefined): number | undefined {
  if (typeof value !== "number" || value <= 0) return undefined;
  return value;
}

/** Branch labels live on the edge for the default renderer; mirror them into data for ours. */
function withEdgeLabel(edge: Edge): Record<string, unknown> | undefined {
  const raw = edge.label === "true" || edge.label === "false" ? edge.label : edge.sourceHandle;
  const label = raw === "true" || raw === "false" ? raw : undefined;
  const existing =
    edge.data && typeof edge.data === "object" ? (edge.data as Record<string, unknown>) : {};
  if (!label) return Object.keys(existing).length > 0 ? existing : undefined;
  return { ...existing, label };
}
