/** Canvas undo/redo history limits and helpers. */
export const HISTORY_LIMIT = 50;
export const EDIT_BATCH_MS = 400;

export function pushPastSnapshot<T>(past: T[], snapshot: T, limit = HISTORY_LIMIT): T[] {
  return [...past.slice(-(limit - 1)), snapshot];
}

export function pushFutureSnapshot<T>(future: T[], snapshot: T, limit = HISTORY_LIMIT): T[] {
  return [snapshot, ...future].slice(0, limit);
}

export function restoredSelection(
  selectedId: string | null,
  nodes: ReadonlyArray<{ id: string }>,
): string | null {
  if (selectedId === null) return null;
  return nodes.some((node) => node.id === selectedId) ? selectedId : null;
}
