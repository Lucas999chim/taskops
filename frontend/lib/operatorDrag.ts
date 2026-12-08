/** Drag payload used by the left Operator Palette and the canvas drop target. */
export const OPERATOR_DRAG_MIME = "application/x-task-orchestrator-operator";

/** Same shape the backend accepts for built-in and plugin operator ids. */
const OPERATOR_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/** True while a palette item is being dragged over the canvas. */
export function hasDraggedOperator(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types).includes(OPERATOR_DRAG_MIME);
}

/** Reads the operator id carried by a palette drag, built-in or plugin. */
export function draggedOperator(dataTransfer: DataTransfer | null): string | null {
  if (!dataTransfer) return null;
  const raw =
    dataTransfer.getData(OPERATOR_DRAG_MIME) || dataTransfer.getData("text/plain");
  return raw && OPERATOR_ID.test(raw) ? raw : null;
}
