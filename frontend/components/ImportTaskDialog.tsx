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

  const missingConnections = preview?.warnings.missing_connections ?? [];
  const missingTasks = preview?.warnings.missing_tasks ?? [];
  const missingVariables = preview?.warnings.missing_variables ?? [];
  const missingPlugins = preview?.warnings.missing_plugins ?? [];
  const envNotes = preview?.environment_notes ?? null;
  const hasAlertNotes =
    envNotes !== null &&
    (envNotes.failure_alerts.alert_on_failure ||
      envNotes.failure_alerts.email_to_count > 0 ||
      envNotes.failure_alerts.email_cc_count > 0 ||
      envNotes.failure_alerts.email_bcc_count > 0 ||
      envNotes.failure_alerts.has_webhook_path);
  const hasEnvNotes =
    envNotes !== null &&
    (envNotes.file_paths.length > 0 || envNotes.run_as_user !== null || hasAlertNotes);
  const hasWarnings =
    missingConnections.length > 0 ||
    missingTasks.length > 0 ||
    missingVariables.length > 0 ||
    missingPlugins.length > 0;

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
            className="max-h-[36vh] shrink-0 space-y-2 overflow-y-auto rounded-lg border border-border bg-surface-2/60 p-3 text-xs"
          >
            {missingConnections.length > 0 ? (
              <div
                role="alert"
                data-testid="import-missing-connections"
                className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2"
              >
                <p className="font-medium text-foreground">
                  Missing connections ({missingConnections.length})
                </p>
                <ul className="list-disc space-y-0.5 pl-4 text-fg-secondary">
                  {missingConnections.map((item, index) => (
                    <li key={`${item.node_id}-${item.field}-${item.kind}-${item.name}-${index}`}>
                      <span className="font-mono">
                        {item.node_id}.{item.field}
                      </span>{" "}
                      {item.field === "python_sdk" ? (
                        <span className="rounded bg-amber-500/20 px-1 py-0.5 font-mono text-[10px] text-foreground">
                          Python SDK
                        </span>
                      ) : null}{" "}
                      · {item.kind} &quot;{item.name}&quot;{" "}
                      {item.field === "python_sdk"
                        ? "not found in target environment."
                        : "will be left unbound."}
                    </li>
                  ))}
                </ul>
                <p className="text-fg-muted">
                  Bind the missing connections on the Design canvas before publishing.
                </p>
              </div>
            ) : null}
            {missingTasks.length > 0 ? (
              <div
                role="alert"
                data-testid="import-missing-tasks"
                className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2"
              >
                <p className="font-medium text-foreground">
                  Missing tasks ({missingTasks.length})
                </p>
                <ul className="list-disc space-y-0.5 pl-4 text-fg-secondary">
                  {missingTasks.map((item, index) => (
                    <li key={`${item.node_id}-${item.field}-${item.name}-${index}`}>
                      <span className="font-mono">
                        {item.node_id}.{item.field}
                      </span>{" "}
                      · task &quot;{item.name}&quot; will be left unbound.
                    </li>
                  ))}
                </ul>
                <p className="text-fg-muted">
                  Re-select target tasks on the Design canvas before publishing.
                </p>
              </div>
            ) : null}
            {missingVariables.length > 0 ? (
              <div
                role="alert"
                data-testid="import-missing-variables"
                className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2"
              >
                <p className="font-medium text-foreground">
                  Missing variables ({missingVariables.length})
                </p>
                <ul className="list-disc space-y-0.5 pl-4 text-fg-secondary">
                  {missingVariables.map((item, index) => (
                    <li key={`${item.node_id}-${item.key}-${index}`}>
                      <span className="font-mono">{item.node_id}</span> ·{" "}
                      <span className="font-mono">{`{{ var.${item.key} }}`}</span> is not
                      defined in visible Variables.
                    </li>
                  ))}
                </ul>
                <p className="text-fg-muted">
                  Create missing centralized Variables before running this task.
                </p>
              </div>
            ) : null}
            {missingPlugins.length > 0 ? (
              <div
                role="alert"
                data-testid="import-missing-plugins"
                className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2"
              >
                <p className="font-medium text-foreground">
                  Missing plugins ({missingPlugins.length})
                </p>
                <ul className="list-disc space-y-0.5 pl-4 text-fg-secondary">
                  {missingPlugins.map((item, index) => (
                    <li key={`${item.node_id}-${item.operator}-${index}`}>
                      <span className="font-mono">{item.node_id}</span> · operator{" "}
                      <span className="font-mono">&quot;{item.operator}&quot;</span> is not
                      installed.
                    </li>
                  ))}
                </ul>
                <p className="text-fg-muted">
                  Draft import is allowed, but publishing is blocked until the plugin is
                  installed.
                </p>
              </div>
            ) : null}
            {hasEnvNotes && envNotes ? (
              <div
                data-testid="import-environment-notes"
                className="space-y-1 rounded-md border border-sky-500/40 bg-sky-500/10 p-2"
              >
                <p className="font-medium text-foreground">Environment checks</p>
                <ul className="list-disc space-y-0.5 pl-4 text-fg-secondary">
                  {envNotes.file_paths.map((item, index) => (
                    <li key={`${item.node_id}-${item.field}-${item.path}-${index}`}>
                      <span className="font-mono">
                        {item.node_id}.{item.field}
                      </span>
                      : <span className="font-mono">{item.path}</span>
                    </li>
                  ))}
                  {envNotes.run_as_user ? (
                    <li>
                      Run-as user: <span className="font-mono">{envNotes.run_as_user}</span>
                    </li>
                  ) : null}
                  {hasAlertNotes ? (
                    <li>
                      Failure alerts: To {envNotes.failure_alerts.email_to_count} · Cc{" "}
                      {envNotes.failure_alerts.email_cc_count} · Bcc{" "}
                      {envNotes.failure_alerts.email_bcc_count} · Webhook path:{" "}
                      {envNotes.failure_alerts.has_webhook_path ? "configured" : "none"}
                    </li>
                  ) : null}
                </ul>
                <p className="text-fg-muted">
                  Verify environment-specific paths, runtime user, and alert recipients
                  before publishing.
                </p>
              </div>
            ) : null}
            {hasWarnings ? null : (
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
          <DialogBody className="flex flex-col gap-3 py-1 pr-1">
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
                rows={preview ? 4 : 7}
                value={jsonText}
                placeholder='{"schema_version": 1, "task": {...}, "definition": {...}}'
                onChange={(event) => applyJsonText(event.target.value)}
                disabled={busy}
                className={`flex min-h-24 w-full resize-y rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] duration-150 placeholder:text-fg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 ${
                  preview ? "max-h-36" : "max-h-56"
                }`}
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
