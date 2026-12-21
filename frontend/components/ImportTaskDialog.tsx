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
  parseImportDocumentText,
  readImportResult,
  type ImportPreview,
  type TaskFolderOption,
} from "@/lib/taskTransfer";

type ImportTaskDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folders: readonly TaskFolderOption[];
  admin: boolean;
  defaultFolderId?: number | null;
  onImported: (taskId: number) => void;
};

export function ImportTaskDialog({
  open,
  onOpenChange,
  folders,
  admin,
  defaultFolderId,
  onImported,
}: ImportTaskDialogProps) {
  const { message } = App.useApp();
  const writableFolders = folders.filter(
    (folder) => admin || folder.can_create_task === true,
  );
  const initialFolder = (() => {
    if (
      defaultFolderId !== undefined &&
      defaultFolderId !== null &&
      writableFolders.some((folder) => folder.id === defaultFolderId)
    ) {
      return String(defaultFolderId);
    }
    if (admin) return "";
    return writableFolders[0] ? String(writableFolders[0].id) : "";
  })();

  const [jsonText, setJsonText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [folderId, setFolderId] = useState(initialFolder);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const busy = previewing || importing;

  function applyJsonText(next: string) {
    setJsonText(next);
    setPreview(null);
    setError(null);
    const parsed = parseImportDocumentText(next);
    if (parsed.ok && !nameTouched && parsed.value.suggestedName.trim() !== "") {
      setName(parsed.value.suggestedName);
    }
  }

  async function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    try {
      const text = await file.text();
      applyJsonText(text);
    } catch {
      setError("Could not read the selected file.");
    }
  }

  async function submit(dryRun: boolean) {
    if (busy) return;
    setError(null);
    const parsed = parseImportDocumentText(jsonText);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    if (!admin && folderId === "") {
      setError("Choose a folder where you have task.edit.");
      return;
    }
    const targetFolder = folderId === "" ? null : Number.parseInt(folderId, 10);
    if (dryRun) setPreviewing(true);
    else setImporting(true);
    try {
      const response = await apiFetch("/dags/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          document: parsed.value.document,
          name: name.trim() === "" ? null : name.trim(),
          folder_id: targetFolder,
          dry_run: dryRun,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setPreview(null);
        setError(explainTransferError(body, response.status, "import"));
        return;
      }
      const result = readImportResult(body);
      if (!result) {
        setError("Import response has an unexpected format.");
        return;
      }
      if (dryRun) {
        setPreview(result);
        return;
      }
      if (result.id === null) {
        setError("Import response did not include a task id.");
        return;
      }
      message.success("Task imported");
      onOpenChange(false);
      onImported(result.id);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setPreviewing(false);
      setImporting(false);
    }
  }

  const missing = preview?.warnings.missing_connections ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy && !nextOpen) onOpenChange(false);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import task JSON</DialogTitle>
          <DialogDescription>
            Import an exported .taskops.json file. The task is created as an unpublished
            Draft with its schedule disabled; connections are re-bound by kind and name.
          </DialogDescription>
        </DialogHeader>
        {preview ? (
          <div
            data-testid="import-preview"
            className="max-h-[30vh] shrink-0 space-y-2 overflow-y-auto rounded-lg border border-border bg-surface-2/60 p-3 text-xs"
          >
            {missing.length > 0 ? (
              <div
                role="alert"
                data-testid="import-missing-connections"
                className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2"
              >
                <p className="font-medium text-foreground">
                  Missing connections ({missing.length})
                </p>
                <ul className="list-disc space-y-0.5 pl-4 text-fg-secondary">
                  {missing.map((item, index) => (
                    <li key={`${item.node_id}-${item.field}-${item.kind}-${item.name}-${index}`}>
                      <span className="font-mono">
                        {item.node_id}.{item.field}
                      </span>{" "}
                      · {item.kind} &quot;{item.name}&quot; will be left unbound.
                    </li>
                  ))}
                </ul>
                <p className="text-fg-muted">
                  Bind the missing connections on the Design canvas before publishing.
                </p>
              </div>
            ) : (
              <p className="font-medium text-emerald-700 dark:text-emerald-300">
                All referenced connections matched and will be re-bound by name.
              </p>
            )}
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">
                Preview: {preview.name}
              </p>
              <p data-testid="import-preview-nodes" className="text-fg-secondary">
                {preview.nodes_count} node{preview.nodes_count === 1 ? "" : "s"} ·{" "}
                {preview.edges_count} edge{preview.edges_count === 1 ? "" : "s"}
                {preview.matched_connections > 0
                  ? ` · ${preview.matched_connections} connection${
                      preview.matched_connections === 1 ? "" : "s"
                    } matched`
                  : ""}
              </p>
            </div>
            <p className="text-fg-muted">
              Creates an unpublished Draft with schedule disabled.
            </p>
          </div>
        ) : null}
        <form
          className="flex min-h-0 flex-1 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="import-task-file">Task JSON file</Label>
              <Input
                id="import-task-file"
                type="file"
                accept=".json,.taskops.json,application/json"
                onChange={(event) => void onFileChange(event)}
                disabled={busy}
              />
              {fileName ? (
                <p className="text-xs text-fg-muted">Loaded {fileName}</p>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="import-task-json">Or paste JSON</Label>
              <textarea
                id="import-task-json"
                aria-label="Task JSON"
                autoFocus
                rows={7}
                value={jsonText}
                placeholder='{"schema_version": 1, "task": {...}, "definition": {...}}'
                onChange={(event) => applyJsonText(event.target.value)}
                disabled={busy}
                className="flex max-h-56 min-h-28 w-full resize-y rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] duration-150 placeholder:text-fg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="import-task-name">Task name</Label>
              <Input
                id="import-task-name"
                autoComplete="off"
                placeholder="Defaults to the name in the JSON"
                maxLength={255}
                value={name}
                onChange={(event) => {
                  const next = event.target.value;
                  setName(next);
                  setNameTouched(next.trim() !== "");
                  setPreview(null);
                  setError(null);
                }}
                disabled={busy}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="import-task-folder">Target folder</Label>
              <Select<string>
                id="import-task-folder"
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
                  setPreview(null);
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

            {preview ? null : (
              <p className="text-xs text-fg-muted">
                Preview checks connections before importing; missing connections are listed at
                the top of this dialog.
              </p>
            )}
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
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void submit(true)}
              disabled={busy || jsonText.trim() === ""}
            >
              {previewing ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              Preview
            </Button>
            <Button
              type="submit"
              disabled={busy || jsonText.trim() === "" || (!admin && folderId === "")}
            >
              {importing ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              Import task
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
