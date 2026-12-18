/** Option lists for the external task sensor's unified task and node pickers. */

export type ExternalTaskChoice = { id: number; name: string };
export type ExternalNodeChoice = { id: string; label: string };
export type ExternalSelectOption = { value: string; label: string };

/** A positive whole number task id, matching the backend validation. */
export function isNumericTaskId(text: string): boolean {
  return /^[1-9][0-9]*$/.test(text.trim());
}

/**
 * Build the task picker options. Saved ids stay visible even when they are not
 * in the loaded list, and a typed positive integer not in the list is offered
 * as an explicit option so the user can apply it with Enter or a click.
 */
export function externalTaskOptions(
  tasks: readonly ExternalTaskChoice[],
  savedTargetId: string,
  query: string,
): ExternalSelectOption[] {
  const options: ExternalSelectOption[] = tasks.map((task) => ({
    value: String(task.id),
    label: `${task.id} ${task.name}`,
  }));
  const saved = savedTargetId.trim();
  if (saved && !options.some((option) => option.value === saved)) {
    options.unshift({ value: saved, label: `Task ${saved}` });
  }
  const typed = query.trim();
  if (isNumericTaskId(typed) && !options.some((option) => option.value === typed)) {
    options.unshift({ value: typed, label: `Use task ID ${typed}` });
  }
  return options;
}

/**
 * Build the node picker options. The blank option waits for the whole task run;
 * a saved node id that is missing from the latest version is kept with a note.
 */
export function externalNodeOptions(
  nodes: readonly ExternalNodeChoice[],
  savedNodeId: string,
): ExternalSelectOption[] {
  const options: ExternalSelectOption[] = [
    { value: "", label: "Whole task run" },
    ...nodes.map((node) => ({ value: node.id, label: node.label })),
  ];
  const saved = savedNodeId.trim();
  if (saved && !options.some((option) => option.value === saved)) {
    options.push({ value: saved, label: `${saved} (not in latest version)` });
  }
  return options;
}
