"use client";

import { useState } from "react";

import {
  explain,
  type FolderDialogState,
  type TaskDetail,
} from "@/components/workspace/workspaceHelpers";
import { apiFetch } from "@/lib/api";
import { downloadTaskExport } from "@/lib/taskTransfer";

type MessageApi = {
  error: (text: string) => void;
  success: (text: string) => void;
};

export function useWorkspaceActions({
  admin,
  canCreateFolderIds,
  selectedFolderId,
  displayedDetail,
  onReload,
  requestNavigate,
  message,
}: {
  admin: boolean;
  canCreateFolderIds: number[];
  selectedFolderId: number | null;
  displayedDetail: TaskDetail | null;
  onReload: () => Promise<void>;
  requestNavigate: (href: string, after?: () => void) => void;
  message: MessageApi;
}) {
  const [folderAccess, setFolderAccess] = useState<{ id: number; name: string } | null>(null);
  const [folderDialog, setFolderDialog] = useState<FolderDialogState>(null);
  const [folderName, setFolderName] = useState("");
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderToDelete, setFolderToDelete] = useState<{ id: number; name: string } | null>(null);
  const [folderDeleting, setFolderDeleting] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createConcurrency, setCreateConcurrency] = useState(1);
  const [createFolderId, setCreateFolderId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importFolderId, setImportFolderId] = useState<number | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);

  function openCreateFolder() {
    setFolderName("");
    setFolderDialog({ mode: "create" });
  }

  function openRenameFolder(folder: { id: number; name: string }) {
    setFolderName(folder.name);
    setFolderDialog({ mode: "rename", folder });
  }

  async function submitFolder() {
    if (!folderDialog || folderSaving) return;
    const name = folderName.trim();
    if (!name) {
      message.error("Enter a folder name");
      return;
    }
    setFolderSaving(true);
    try {
      const create = folderDialog.mode === "create";
      const response = await apiFetch(
        create ? "/folders" : `/folders/${folderDialog.folder.id}`,
        {
          method: create ? "POST" : "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        },
      );
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      message.success(create ? "Folder created" : "Folder renamed");
      setFolderDialog(null);
      await onReload();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setFolderSaving(false);
    }
  }

  async function removeFolder() {
    if (!folderToDelete || folderDeleting) return;
    setFolderDeleting(true);
    try {
      const response = await apiFetch(`/folders/${folderToDelete.id}`, { method: "DELETE" });
      const body: unknown = response.status === 204 ? null : await response.json().catch(() => null);
      if (!response.ok && response.status !== 204) {
        message.error(explain(body, response.status));
        return;
      }
      message.success("Folder deleted");
      if (selectedFolderId === folderToDelete.id) requestNavigate("/tasks");
      setFolderToDelete(null);
      await onReload();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setFolderDeleting(false);
    }
  }

  function openImport(folderId: number | null) {
    setImportFolderId(folderId);
    setImportOpen(true);
  }

  async function exportCurrentTask() {
    if (!displayedDetail) return;
    try {
      await downloadTaskExport(displayedDetail.id, displayedDetail.name);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Export failed");
    }
  }

  function startCreate(folder?: number | null) {
    setCreateName("");
    setCreateDescription("");
    setCreateConcurrency(1);
    setCreateFolderId(
      folder === null || folder === undefined
        ? admin
          ? ""
          : String(canCreateFolderIds[0] ?? "")
        : String(folder),
    );
    setCreateOpen(true);
  }

  async function createTask() {
    if (creating) return;
    const name = createName.trim();
    if (!name) {
      message.error("Enter a task name");
      return;
    }
    if (!Number.isInteger(createConcurrency) || createConcurrency < 1) {
      message.error("Concurrency must be an integer of at least 1");
      return;
    }
    if (!admin && createFolderId === "") {
      message.error("Choose a folder where you have task.edit");
      return;
    }
    setCreating(true);
    try {
      const response = await apiFetch("/dags", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          concurrency: createConcurrency,
          description: createDescription.trim() || null,
          folder_id: createFolderId === "" ? null : Number.parseInt(createFolderId, 10),
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const createdId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      setCreateOpen(false);
      message.success("Task created");
      if (createdId === null) {
        await onReload();
        return;
      }
      requestNavigate(`/tasks/${createdId}?tab=design`);
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setCreating(false);
    }
  }

  return {
    folderAccess,
    setFolderAccess,
    folderDialog,
    setFolderDialog,
    folderName,
    setFolderName,
    folderSaving,
    folderToDelete,
    setFolderToDelete,
    folderDeleting,
    createOpen,
    setCreateOpen,
    createName,
    setCreateName,
    createDescription,
    setCreateDescription,
    createConcurrency,
    setCreateConcurrency,
    createFolderId,
    setCreateFolderId,
    creating,
    importOpen,
    setImportOpen,
    importFolderId,
    cloneOpen,
    setCloneOpen,
    openCreateFolder,
    openRenameFolder,
    submitFolder,
    removeFolder,
    openImport,
    exportCurrentTask,
    startCreate,
    createTask,
  };
}
