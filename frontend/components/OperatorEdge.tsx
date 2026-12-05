"use client";

import { useCanvasRun } from "@/components/CanvasRunWatch";
import { createContext, useContext } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps,
} from "@xyflow/react";

export type OperatorEdgeData = {
  label?: "true" | "false";
};

/** Canvas interaction shared with every edge. */
export const EdgeUiContext = createContext<{
  hoveredEdgeId: string | null;
  readOnly: boolean;
  deleteEdge: (edgeId: string) => void;
} | null>(null);

export function OperatorEdge({
  id,
  source,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  style,
  selected,
  data,
}: EdgeProps) {
  const ui = useContext(EdgeUiContext);
  const watched = useCanvasRun();
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.32,
  });
  const label = readEdgeLabel(data);
  const hovered = ui?.hoveredEdgeId === id;
  const showDelete = Boolean(ui && !ui.readOnly && (selected || hovered));
  const activeTone = watched?.marks.get(source);
  const animated =
    activeTone === "running" || activeTone === "checking" || activeTone === "queued";
  const stroke = edgeStroke(label, Boolean(selected), animated);

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        interactionWidth={22}
        className={[
          "operator-edge",
          selected ? "is-selected" : "",
          animated ? "is-active" : "",
          label ? `is-branch-${label}` : "",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ ...style, stroke, strokeWidth: selected ? 2.2 : 1.6 }}
      />
      {label ? (
        <EdgeLabelRenderer>
          <div
            className={`operator-edge__label is-branch-${label}`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
      {showDelete ? (
        <EdgeLabelRenderer>
          <button
            type="button"
            className="operator-edge__delete nodrag nopan"
            aria-label={`Delete connection ${source} to ${id.split("->")[1] ?? "target"}`}
            title="Delete connection"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX + (label ? 26 : 0)}px, ${labelY}px)`,
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              ui?.deleteEdge(id);
            }}
          >
            ×
          </button>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

function readEdgeLabel(data: unknown): "true" | "false" | undefined {
  if (!data || typeof data !== "object") return undefined;
  const raw = (data as { label?: unknown }).label;
  return raw === "true" || raw === "false" ? raw : undefined;
}

function edgeStroke(
  label: "true" | "false" | undefined,
  selected: boolean,
  animated: boolean,
): string {
  if (label === "true") return "var(--tone-success-dot)";
  if (label === "false") return "var(--tone-failed-dot)";
  if (animated) return "var(--primary)";
  if (selected) return "var(--primary)";
  return "var(--fg-muted)";
}
