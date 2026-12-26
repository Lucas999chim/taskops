export const DEFAULT_WORKSPACE_NAME = "TaskOps";
export const DEFAULT_WORKSPACE_TAGLINE = "Task control plane";
export const WORKSPACE_NAME_MAX_LENGTH = 40;
export const WORKSPACE_TAGLINE_MAX_LENGTH = 80;

export const APPEARANCE_CHANGE_EVENT = "taskops:appearance-change";

export type WorkspaceAppearance = {
  workspace_name: string;
  workspace_tagline: string;
};

/** Collapse control characters and whitespace into clean single-line text. */
export function cleanWorkspaceText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
}

export function resolveWorkspaceName(value: unknown): string {
  const cleaned = cleanWorkspaceText(value, WORKSPACE_NAME_MAX_LENGTH);
  return cleaned || DEFAULT_WORKSPACE_NAME;
}

export function resolveWorkspaceTagline(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_WORKSPACE_TAGLINE;
  return cleanWorkspaceText(value, WORKSPACE_TAGLINE_MAX_LENGTH);
}

/** Notify mounted headers, login screen, and title observers of updates. */
export function announceAppearance(next: WorkspaceAppearance): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<WorkspaceAppearance>(APPEARANCE_CHANGE_EVENT, {
      detail: {
        workspace_name: resolveWorkspaceName(next.workspace_name),
        workspace_tagline: resolveWorkspaceTagline(next.workspace_tagline),
      },
    }),
  );
}
