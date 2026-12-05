import { isOperator, type OperatorName } from "@/lib/dagDefinition";

/** Drag payload used by the left Operator Palette and the canvas drop target. */
export const OPERATOR_DRAG_MIME = "application/x-task-orchestrator-operator";

/** True while a palette item is being dragged over the canvas. */
export function hasDraggedOperator(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types).includes(OPERATOR_DRAG_MIME);
}

/** Reads and validates the operator type carried by a palette drag. */
export function draggedOperator(dataTransfer: DataTransfer | null): OperatorName | null {
  if (!dataTransfer) return null;
  const raw =
    dataTransfer.getData(OPERATOR_DRAG_MIME) || dataTransfer.getData("text/plain");
  return raw && isOperator(raw) ? raw : null;
}
