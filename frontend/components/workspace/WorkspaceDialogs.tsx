"use client";

import { Loader2 } from "lucide-react";

import { CloneTaskDialog } from "@/components/CloneTaskDialog";
import { ImportTaskDialog } from "@/components/ImportTaskDialog";
import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/kit";
import {
  DISABLE_TASK_CONFIRM,
  type FolderDialogState,
  type FolderRow,
  type TaskDetail,
} from "@/components/workspace/workspaceHelpers";

export function WorkspaceDisableTaskDialog({
  open,
  togglingEnabled,
  onClose,
  onConfirm,
}: {
  open: boolean;
  togglingEnabled: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !togglingEnabled) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Disable task?</DialogTitle>
          <DialogDescription>{DISABLE_TASK_CONFIRM}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <p className="text-sm text-fg-secondary">
            Existing runs finish normally. Historical runs, logs, versions, and saved
            schedule rules stay available to editors, so re-enabling needs no re-entry.
          </p>
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={togglingEnabled}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            data-testid="confirm-disable-task"
            disabled={togglingEnabled}
            onClick={onConfirm}
          >
            {togglingEnabled ? "Disabling…" : "Disable task"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WorkspaceDialogs({
  admin,
  folders,
  displayedDetail,
  folderAccess,
  folderDialog,
  folderName,
  folderSaving,
  folderToDelete,
  folderDeleting,
  importOpen,
  importFolderId,
  cloneOpen,
  createOpen,
  createName,
  createDescription,
  createConcurrency,
  createFolderId,
  creating,
  onCloseFolderAccess,
  onFolderNameChange,
  onCloseFolderDialog,
  onSubmitFolder,
  onCloseFolderDelete,
  onConfirmDeleteFolder,
  onCloseImport,
  onImported,
  onCloseClone,
  onCloned,
  onCloseCreate,
  onCreateNameChange,
  onCreateDescriptionChange,
  onCreateFolderIdChange,
  onCreateConcurrencyChange,
  onSubmitCreate,
  onReload,
}: {
  admin: boolean;
  folders: FolderRow[];
  displayedDetail: TaskDetail | null;
  folderAccess: { id: number; name: string } | null;
  folderDialog: FolderDialogState;
  folderName: string;
  folderSaving: boolean;
  folderToDelete: { id: number; name: string } | null;
  folderDeleting: boolean;
  importOpen: boolean;
  importFolderId: number | null;
  cloneOpen: boolean;
  createOpen: boolean;
  createName: string;
  createDescription: string;
  createConcurrency: number;
  createFolderId: string;
  creating: boolean;
  onCloseFolderAccess: () => void;
  onFolderNameChange: (value: string) => void;
  onCloseFolderDialog: () => void;
  onSubmitFolder: () => void;
  onCloseFolderDelete: () => void;
  onConfirmDeleteFolder: () => void;
  onCloseImport: () => void;
  onImported: (taskId: number) => void;
  onCloseClone: () => void;
  onCloned: (taskId: number) => void;
  onCloseCreate: () => void;
  onCreateNameChange: (value: string) => void;
  onCreateDescriptionChange: (value: string) => void;
  onCreateFolderIdChange: (value: string) => void;
  onCreateConcurrencyChange: (value: number) => void;
  onSubmitCreate: () => void;
  onReload: () => void;
}) {
  return (
    <>
      {folderAccess ? (
        <TaskAccessDialog
          folderId={folderAccess.id}
          folderName={folderAccess.name}
          open
          onOpenChange={(open) => {
            if (!open) onCloseFolderAccess();
          }}
          onSaved={onReload}
        />
      ) : null}

      <Dialog
        open={folderDialog !== null}
        onOpenChange={(open) => {
          if (!open && !folderSaving) onCloseFolderDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {folderDialog?.mode === "rename" ? "Rename folder" : "New folder"}
            </DialogTitle>
            <DialogDescription>
              {folderDialog?.mode === "rename"
                ? "Rename this folder. Tasks inside it keep their place."
                : "Folders group tasks and carry their own access rules."}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              onSubmitFolder();
            }}
          >
            <DialogBody>
              <div className="space-y-1.5">
                <Label htmlFor="folder-name">Folder name</Label>
                <Input
                  id="folder-name"
                  autoFocus
                  maxLength={255}
                  placeholder="Folder name"
                  value={folderName}
                  onChange={(event) => onFolderNameChange(event.target.value)}
                />
              </div>
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={folderSaving}
                onClick={onCloseFolderDialog}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={folderSaving || folderName.trim() === ""}>
                {folderSaving
                  ? "Saving…"
                  : folderDialog?.mode === "rename"
                    ? "Save name"
                    : "Create folder"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={folderToDelete !== null}
        onOpenChange={(open) => {
          if (!open && !folderDeleting) onCloseFolderDelete();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete folder?</DialogTitle>
            <DialogDescription>
              Only an empty folder can be deleted. Tasks inside will not be removed; move them
              out first.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="rounded-lg border border-border bg-surface-2/60 px-3 py-2 font-mono text-xs">
              {folderToDelete?.name}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={folderDeleting}
              onClick={onCloseFolderDelete}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={folderDeleting}
              onClick={onConfirmDeleteFolder}
            >
              {folderDeleting ? "Deleting…" : "Delete folder"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {importOpen ? (
        <ImportTaskDialog
          open
          onOpenChange={(open) => {
            if (!open) onCloseImport();
          }}
          folders={folders}
          admin={admin}
          defaultFolderId={importFolderId}
          onImported={onImported}
        />
      ) : null}

      {cloneOpen && displayedDetail ? (
        <CloneTaskDialog
          open
          onOpenChange={(open) => {
            if (!open) onCloseClone();
          }}
          task={displayedDetail}
          source={displayedDetail.published ? "active" : "draft"}
          folders={folders}
          admin={admin}
          onCloned={onCloned}
        />
      ) : null}

      <Dialog open={createOpen} onOpenChange={(open) => (!creating ? (open ? undefined : onCloseCreate()) : null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>
              Create a task, then add nodes in Design and publish a version.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              onSubmitCreate();
            }}
          >
            <DialogBody className="flex flex-col gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="new-task-name">Name</Label>
                <Input
                  id="new-task-name"
                  autoFocus
                  placeholder="Task name"
                  maxLength={255}
                  value={createName}
                  onChange={(event) => onCreateNameChange(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-task-description">Description</Label>
                <textarea
                  id="new-task-description"
                  placeholder="Description"
                  rows={2}
                  value={createDescription}
                  onChange={(event) => onCreateDescriptionChange(event.target.value)}
                  className="flex min-h-16 w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] duration-150 placeholder:text-fg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-task-folder">Folder</Label>
                <Select<string>
                  id="new-task-folder"
                  aria-label="Task folder"
                  value={createFolderId}
                  options={[
                    ...(admin ? [{ value: "", label: "No folder" }] : []),
                    ...folders
                      .filter((folder) => admin || folder.can_create_task === true)
                      .map((folder) => ({
                        value: String(folder.id),
                        label: folder.name,
                      })),
                  ]}
                  onChange={(value) => onCreateFolderIdChange(value ?? "")}
                  placeholder={admin ? "No folder" : "Select a folder"}
                  style={{ width: "100%" }}
                />
                {admin ? null : (
                  <p className="text-xs text-fg-muted">
                    A task must be created in a folder where you have task.edit.
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-task-concurrency">Concurrency</Label>
                <Input
                  id="new-task-concurrency"
                  type="number"
                  min={1}
                  step={1}
                  value={createConcurrency}
                  onChange={(event) => {
                    const next = Number.parseInt(event.target.value, 10);
                    onCreateConcurrencyChange(Number.isNaN(next) ? 1 : next);
                  }}
                />
                <p className="text-xs text-fg-muted">Maximum simultaneous formal runs</p>
              </div>
            </DialogBody>
            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={onCloseCreate}
                disabled={creating}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={creating || (!admin && createFolderId === "")}
              >
                {creating ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                Create
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
