/** Pure permission helpers shared by the editor-facing UI and its unit tests. */

import type { RoleName } from "@/lib/session";

export type ConnectionViewer = {
  role: RoleName;
  is_global_admin?: boolean;
};

export type FolderChoice = {
  id: number;
  name: string;
  can_create_task?: boolean;
};

export function canManageConnections(me: ConnectionViewer | null): boolean {
  if (!me) return false;
  return (
    me.role === "developer" ||
    me.role === "admin" ||
    me.is_global_admin === true
  );
}

export function connectionEmptyHint(canManage: boolean): string {
  return canManage
    ? "No connections yet. Add one on the Connections page."
    : "No connections available yet. Ask an admin to add one.";
}

export function connectionFailedHint(canManage: boolean): string {
  return canManage
    ? "Saved connections could not be loaded. Check the Connections page."
    : "Saved connections could not be loaded. Ask an admin to check the connections.";
}

export type FolderSelectOption = { value: string; label: string };

/**
 * Folder choices for the Design settings drawer.
 *
 * Admins can move a task anywhere, including out of every folder. Everyone
 * else only sees writable folders; when the task currently lives in a folder
 * they cannot edit, that folder stays selected as a read-only option so the
 * current value is never silently lost or rewritten.
 */
export function designFolderOptions(
  folders: readonly FolderChoice[],
  currentFolderId: number | null,
  admin: boolean,
): { options: FolderSelectOption[]; currentReadOnly: boolean } {
  if (admin) {
    return {
      options: [
        { value: "", label: "No folder" },
        ...folders.map((folder) => ({
          value: String(folder.id),
          label: folder.name,
        })),
      ],
      currentReadOnly: false,
    };
  }
  const writable = folders.filter((folder) => folder.can_create_task === true);
  const options: FolderSelectOption[] = writable.map((folder) => ({
    value: String(folder.id),
    label: folder.name,
  }));
  const currentReadOnly =
    currentFolderId !== null &&
    !writable.some((folder) => folder.id === currentFolderId);
  if (currentReadOnly) {
    const current = folders.find((folder) => folder.id === currentFolderId);
    options.unshift({
      value: String(currentFolderId),
      label: `${current?.name ?? `Folder #${currentFolderId}`} (read-only)`,
    });
  }
  return { options, currentReadOnly };
}

/** Folders offered by the Tasks list "Move to folder" submenu. */
export function taskMoveFolderTargets(
  folders: readonly FolderChoice[],
  currentFolderId: number | null,
  admin: boolean,
): FolderChoice[] {
  if (admin) return [...folders];
  return folders.filter(
    (folder) =>
      folder.can_create_task === true && folder.id !== currentFolderId,
  );
}

/** Explorer groups accept drops only when the actor may move a task there. */
export function canDropOnExplorerGroup(
  group: { id: number | null; canCreateTask: boolean },
  admin: boolean,
): boolean {
  if (admin) return true;
  return group.id !== null && group.canCreateTask === true;
}
