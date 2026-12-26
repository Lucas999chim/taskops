"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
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
  Search,
  Undo2,
} from "lucide-react";
import { OperatorNode } from "@/components/OperatorNode";
import { EdgeUiContext, OperatorEdge } from "@/components/OperatorEdge";
import { canConnect, type OperatorFlowNode } from "@/lib/dagFlow";
import {
  fallbackOperatorEntries,
  filterOperatorEntries,
  type OperatorCatalogEntry,
} from "@/lib/operatorCatalog";
import { hasDraggedOperator, draggedOperator } from "@/lib/operatorDrag";
import { operatorAccent } from "@/lib/operatorVisuals";

const nodeTypes = { operator: OperatorNode };
const edgeTypes = { operator: OperatorEdge };

export type CanvasHint = {
  title: string;
  steps: readonly string[];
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
    operator: string,
    position: { x: number; y: number },
    sourceId: string,
    sourceHandle: string | null,
  ) => void;
  onAddAt?: (operator: string, position: { x: number; y: number }) => void;
  onDropOperator?: (operator: string, position: { x: number; y: number }) => void;
  /** Built-in and custom operators offered by the quick-add menu. */
  operatorEntries?: readonly OperatorCatalogEntry[];
  quickAddToken?: number;
  onAutoLayout: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onRegisterInsertPoint?: (getPoint: () => { x: number; y: number }) => void;
  canUndo: boolean;
  canRedo: boolean;
  fitToken: number;
  hint?: CanvasHint | null;
  readOnly?: boolean;
};

const CANVAS_FIT_PADDING = { top: "10%", right: "10%", bottom: "10%", left: "10%" } as const;
const CANVAS_MIN_ZOOM = 0.35;
const CANVAS_NODE_DRAG_THRESHOLD = 5;
const CANVAS_NODE_CLICK_DISTANCE = 5;

type QuickAddState = {
  x: number;
  y: number;
  flow: { x: number; y: number };
  sourceId: string | null;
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
  onAddAt,
  onDropOperator,
  operatorEntries,
  quickAddToken = 0,
  onAutoLayout,
  onUndo,
  onRedo,
  onRegisterInsertPoint,
  canUndo,
  canRedo,
  fitToken,
  hint,
  readOnly = false,
}: CanvasProps) {
  const flow = useReactFlow<OperatorFlowNode>();
  const viewport = useViewport();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [quickAdd, setQuickAdd] = useState<QuickAddState | null>(null);
  const quickAddRequest = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: CANVAS_FIT_PADDING });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [flow, fitToken]);


  const getInsertPoint = useCallback(() => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    const center = rect
      ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    return flow.screenToFlowPosition(center);
  }, [flow]);

  useEffect(() => {
    onRegisterInsertPoint?.(getInsertPoint);
  }, [getInsertPoint, onRegisterInsertPoint]);

  useEffect(() => {
    if (quickAddToken === quickAddRequest.current) return;
    quickAddRequest.current = quickAddToken;
    if (readOnly) return;
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    const screen = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    setQuickAdd({
      x: rect.width / 2,
      y: rect.height / 2,
      flow: flow.screenToFlowPosition(screen),
      sourceId: null,
      sourceHandle: null,
    });
  }, [flow, quickAddToken, readOnly]);

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (readOnly || !onDropOperator || !hasDraggedOperator(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    [onDropOperator, readOnly],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (readOnly || !onDropOperator) return;
      const operator = draggedOperator(event.dataTransfer);
      if (!operator) return;
      event.preventDefault();
      setQuickAdd(null);
      onDropOperator(
        operator,
        flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }),
      );
    },
    [flow, onDropOperator, readOnly],
  );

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
    <div
      className="design-canvas__frame"
      ref={wrapperRef}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <EdgeUiContext.Provider value={{ hoveredEdgeId, readOnly, deleteEdge }}>
      <div className="design-canvas__flow">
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
        nodeDragThreshold={CANVAS_NODE_DRAG_THRESHOLD}
        nodeClickDistance={CANVAS_NODE_CLICK_DISTANCE}
        minZoom={CANVAS_MIN_ZOOM}
        fitView
        proOptions={{ hideAttribution: false }}
      >
        <Background gap={20} color="var(--border)" />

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
      </div>
        <div className="canvas-toolbar-dock">
  <div className="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
              <button
                type="button"
                className="canvas-tool"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={viewport.zoom <= CANVAS_MIN_ZOOM}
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
                onClick={() => void flow.fitView({ padding: CANVAS_FIT_PADDING, duration: 200 })}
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
            </div>
        </div>
      </EdgeUiContext.Provider>
      {quickAdd ? (
        <QuickAddMenu
          state={quickAdd}
          entries={operatorEntries}
          onPick={(operator) => {
            if (quickAdd.sourceId) {
              onQuickAdd?.(operator, quickAdd.flow, quickAdd.sourceId, quickAdd.sourceHandle);
            } else {
              onAddAt?.(operator, quickAdd.flow);
            }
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
  entries,
  onPick,
  onClose,
}: {
  state: QuickAddState;
  entries?: readonly OperatorCatalogEntry[];
  onPick: (operator: string) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeItemRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState({ left: state.x, top: state.y });
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const catalogEntries = useMemo(
    () => (entries && entries.length > 0 ? entries : fallbackOperatorEntries()),
    [entries],
  );
  const filtered = useMemo(
    () => filterOperatorEntries(catalogEntries, query),
    [catalogEntries, query],
  );

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const parent = menu?.offsetParent as HTMLElement | null;
    if (!menu || !parent) return;
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    const maxLeft = Math.max(8, parent.clientWidth - menuWidth - 8);
    const left = Math.min(Math.max(8, state.x), maxLeft);
    // The docked toolbar sits at the bottom; prefer opening upward when the
    // drop point is too low for the full menu.
    const bottomLimit = parent.clientHeight - 56;
    const top =
      state.y + menuHeight > bottomLimit
        ? Math.max(8, state.y - menuHeight - 16)
        : state.y;
    setPosition({ left, top });
  }, [state.x, state.y]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, filtered]);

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

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) =>
        filtered.length === 0 ? 0 : (current + 1) % filtered.length,
      );
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) =>
        filtered.length === 0 ? 0 : (current - 1 + filtered.length) % filtered.length,
      );
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = filtered[activeIndex];
      if (option) onPick(option.id);
    }
  }

  return (
    <div
      ref={menuRef}
      className="quick-add-menu"
      role="menu"
      aria-label="Quick add operator"
      style={{ left: position.left, top: position.top }}
    >
      <p className="quick-add-menu__title">Add a node here</p>
      <div className="quick-add-menu__search">
        <Search className="quick-add-menu__search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="quick-add-menu__search-input"
          data-testid="quick-add-search"
          aria-label="Search operators"
          placeholder="Search operators"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={onSearchKeyDown}
        />
      </div>
      {filtered.length === 0 ? (
        <p className="quick-add-menu__empty" data-testid="quick-add-empty">
          No matching operators
        </p>
      ) : (
        <div className="quick-add-menu__grid" role="presentation">
          {filtered.map((option, index) => (
            <button
              key={option.id}
              ref={index === activeIndex ? activeItemRef : undefined}
              type="button"
              role="menuitem"
              aria-label={option.label}
              className={`quick-add-menu__item${index === activeIndex ? " is-active" : ""}`}
              data-active={index === activeIndex ? "true" : undefined}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => onPick(option.id)}
            >
              <span
                className="quick-add-menu__swatch"
                style={{ background: operatorAccent(option.id, option.kind) }}
                aria-hidden="true"
              />
              <span className="quick-add-menu__item-text">
                <span className="quick-add-menu__item-label">{option.label}</span>
                {option.description ? (
                  <span className="quick-add-menu__item-desc">{option.description}</span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      )}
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


/** Branch labels live on the edge for the default renderer; mirror them into data for ours. */
function withEdgeLabel(edge: Edge): Record<string, unknown> | undefined {
  const raw = edge.label === "true" || edge.label === "false" ? edge.label : edge.sourceHandle;
  const label = raw === "true" || raw === "false" ? raw : undefined;
  const existing =
    edge.data && typeof edge.data === "object" ? (edge.data as Record<string, unknown>) : {};
  if (!label) return Object.keys(existing).length > 0 ? existing : undefined;
  return { ...existing, label };
}
