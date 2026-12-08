/** Parsing helpers for the server-wide switches in Admin → Folders. */

export function readExamplesSetting(body: unknown): boolean | null {
  if (!body || typeof body !== "object") return null;
  const value = (body as { show_builtin_examples?: unknown }).show_builtin_examples;
  return typeof value === "boolean" ? value : null;
}

export function examplesToggleMessage(show: boolean): string {
  return show
    ? "Built-in examples are visible again"
    : "Built-in examples are hidden from task lists";
}
