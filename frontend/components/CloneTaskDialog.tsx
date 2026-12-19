"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";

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
import { App, Select } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import {
  explainTransferError,
  type TaskFolderOption,
} from "@/lib/taskTransfer";

type CloneTaskDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: {
    id: number;
    name: string;
    folder_id: number | null;
    published?: boolean;
  };
  source: "active" | "draft";
  folders: readonly TaskFolderOption[];
  admin: boolean;
  onCloned: (taskId: number) => void;
};

export function CloneTaskDialog({
  open,
  onOpenChange,
  task,
  source,
  folders,
  admin,
  onCloned,
}: CloneTaskDialogProps) {
  const { message } = App.useApp();
  const writableFolders = folders.filter(
    (folder) => admin || folder.can_create_task === true,
  );
  const initialFolder = (() => {
    if (
      task.folder_id !== null &&
      writableFolders.some((folder) => folder.id === task.folder_id)
    ) {
      return String(task.folder_id);
    }
    if (admin) return "";
    return writableFolders[0] ? String(writableFolders[0].id) : "";
  })();
  const [name, setName] = useState(`${task.name} (copy)`.slice(0, 255));
  const [folderId, setFolderId] = useState(initialFolder);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    if (submitting) return;
    setError(null);
    const trimmed = name.trim();
    if (trimmed === "") {
      setError("Enter a task name.");
      return;
    }
    if (!admin && folderId === "") {
      setError("Choose a folder where you have task.edit.");
      return;
    }
    const targetFolder = folderId === "" ? null : Number.parseInt(folderId, 10);
    setSubmitting(true);
    try {
      const response = await apiFetch(`/dags/${task.id}/clone`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: trimmed, folder_id: targetFolder, source }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(explainTransferError(body, response.status, "clone"));
        return;
      }
      const createdId =
        body && typeof body === "object" && "id" in body && typeof body.id === "number"
          ? body.id
          : null;
      if (createdId === null) {
        setError("Clone response did not include a task id.");
        return;
      }
      message.success("Task cloned");
      onOpenChange(false);
      onCloned(createdId);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting && !nextOpen) onOpenChange(false);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Clone task</DialogTitle>
          <DialogDescription>
            Create an independent Draft copy of {task.name} from its{" "}
            {source === "active" ? "active published version" : "saved draft"}. The clone
            starts with schedule disabled and is not published.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="clone-task-name">New task name</Label>
              <Input
                id="clone-task-name"
                autoFocus
                autoComplete="off"
                maxLength={255}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
                disabled={submitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="clone-task-folder">Target folder</Label>
              <Select<string>
                id="clone-task-folder"
                aria-label="Target folder"
                value={folderId}
                options={[
                  ...(admin ? [{ value: "", label: "No folder" }] : []),
                  ...writableFolders.map((folder) => ({
                    value: String(folder.id),
                    label: folder.name,
                  })),
                ]}
                onChange={(value) => {
                  setFolderId(value ?? "");
                  setError(null);
                }}
                placeholder={admin ? "No folder" : "Select a folder"}
                style={{ width: "100%" }}
              />
              {admin ? null : (
                <p className="text-xs text-fg-muted">
                  A task must be created in a folder where you have task.edit.
                </p>
              )}
            </div>
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              Clone task
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
