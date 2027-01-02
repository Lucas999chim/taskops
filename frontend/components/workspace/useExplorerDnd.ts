"use client";

import { useMemo, useState, type Dispatch, type DragEvent, type SetStateAction } from "react";

import { explain, type FolderRow, type TaskDetail, type TaskRow } from "@/components/workspace/workspaceHelpers";
import { apiFetch } from "@/lib/api";
import { canDropOnExplorerGroup } from "@/lib/editorAccess";
import { evictQueryCache, invalidateQueryCache } from "@/lib/queryCache";
import { hasTaskPermission, type TaskPermission } from "@/lib/session";
import {
  oneTaskWithFolder,
  withTaskFolder,
  type ExplorerGroup,
  type ExplorerTask,
} from "@/lib/taskWorkspace";

type MessageApi = {
  error: (text: string) => void;
  success: (text: string) => void;
};

export function useExplorerDnd({
  admin,
  tasks,
  folders,
  tree,
  detail,
  setTasks,
  setDetail,
  onReload,
  message,
}: {
  admin: boolean;
  tasks: TaskRow[];
  folders: FolderRow[];
  tree: ExplorerGroup[];
  detail: TaskDetail | null;
  setTasks: Dispatch<SetStateAction<TaskRow[]>>;
  setDetail: Dispatch<SetStateAction<TaskDetail | null>>;
  onReload: () => Promise<void>;
  message: MessageApi;
}) {
  const [draggingTaskId, setDraggingTaskId] = useState<number | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);

  // While a task is in flight, keep an Unassigned target reachable for admins
  // even when every task currently sits inside a folder. Non-admins never get
  // a synthetic Unassigned drop target.
  const dragTree = useMemo(() => {
    if (draggingTaskId === null || !admin) return tree;
    if (tree.some((group) => group.id === null)) return tree;
    return [...tree, { id: null, name: "Unassigned", canCreateTask: false, tasks: [] }];
  }, [tree, draggingTaskId, admin]);

  const draggingTask =
    draggingTaskId === null
      ? null
      : tasks.find((task) => task.id === draggingTaskId) ?? null;
  const draggingFolderId = draggingTask?.folder_id ?? null;

  function canDragTask(task: ExplorerTask & { permissions?: TaskPermission[] }): boolean {
    return admin || hasTaskPermission(task.permissions, "task.edit");
  }

  function onTaskDragStart(
    event: DragEvent<HTMLAnchorElement>,
    task: ExplorerTask & { permissions?: TaskPermission[] },
  ) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(task.id));
    setDraggingTaskId(task.id);
  }

  function onTaskDragEnd() {
    setDraggingTaskId(null);
    setDragOverGroup(null);
  }

  function onGroupDragOver(
    event: DragEvent<HTMLDivElement>,
    group: { id: number | null; canCreateTask: boolean },
    key: string,
  ) {
    if (draggingTaskId === null) return;
    if (!canDropOnExplorerGroup(group, admin, draggingFolderId)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverGroup !== key) setDragOverGroup(key);
  }

  function onGroupDragLeave(event: DragEvent<HTMLDivElement>, key: string) {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    if (dragOverGroup === key) setDragOverGroup(null);
  }

  function onGroupDrop(
    event: DragEvent<HTMLDivElement>,
    group: { id: number | null; canCreateTask: boolean },
  ) {
    if (!canDropOnExplorerGroup(group, admin, draggingFolderId)) return;
    event.preventDefault();
    const taskId = Number.parseInt(event.dataTransfer.getData("text/plain"), 10);
    setDragOverGroup(null);
    setDraggingTaskId(null);
    if (!Number.isInteger(taskId)) return;
    void moveTaskToFolder(taskId, group.id);
  }

  async function moveTaskToFolder(taskId: number, folderId: number | null) {
    const task = tasks.find((row) => row.id === taskId);
    if (!task || task.folder_id === folderId) return;
    const previous = task.folder_id;
    const previousName = task.folder_name ?? null;
    const nextName =
      folderId === null ? null : folders.find((folder) => folder.id === folderId)?.name ?? null;
    const previousDetailName =
      detail && detail.id === taskId ? detail.folder_name : undefined;
    const rollback = () => {
      setTasks((rows) => withTaskFolder(rows, taskId, previous, previousName));
      setDetail((current) =>
        oneTaskWithFolder(current, taskId, previous, previousDetailName ?? null),
      );
    };
    setTasks((rows) => withTaskFolder(rows, taskId, folderId, nextName));
    // The header badge beside the task name reads from detail, not the
    // explorer list, so move it in the same optimistic update.
    setDetail((current) => oneTaskWithFolder(current, taskId, folderId, nextName));
    try {
      const response = await apiFetch(`/dags/${taskId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folder_id: folderId, concurrency: task.concurrency }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        rollback();
        message.error(explain(body, response.status));
        return;
      }
      const folderName =
        folderId === null
          ? "Unassigned"
          : folders.find((folder) => folder.id === folderId)?.name ?? "folder";
      message.success(`"${task.name}" moved to ${folderName}`);
      evictQueryCache(`task-detail:${taskId}`);
      invalidateQueryCache(["dags:list", "folders:list", "dashboard:"]);
      void onReload();
    } catch (cause: unknown) {
      rollback();
      message.error(cause instanceof Error ? cause.message : "Request failed");
    }
  }

  return {
    draggingTaskId,
    dragOverGroup,
    dragTree,
    draggingFolderId,
    canDragTask,
    onTaskDragStart,
    onTaskDragEnd,
    onGroupDragOver,
    onGroupDragLeave,
    onGroupDrop,
  };
}
