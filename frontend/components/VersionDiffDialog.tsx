"use client";

import { AlertTriangle, Check, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";
import { isSessionEnding } from "@/lib/session";
import { cn } from "@/lib/utils";
import {
  diffDefinitions,
  type DiffLine,
  type FieldDiff,
  type InputDiff,
  type NodeDiff,
  type NodeDiffStatus,
  type SchemaChangeStatus,
  type VariableDiff,
} from "@/lib/versionDiff";

export const DRAFT_SELECTION = "draft";

export function versionSelection(versionId: number): string {
  return `version:${versionId}`;
}

function parseVersionSelection(value: string): number | null {
  if (!value.startsWith("version:")) return null;
  const parsed = Number.parseInt(value.slice("version:".length), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

type VersionRow = {
  id: number;
  version: number;
  is_active: boolean;
  archived: boolean;
  definition?: unknown;
};

type SnapshotOption = { value: string; label: string };

function readVersionRows(body: unknown): VersionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: VersionRow[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "number" || typeof record.version !== "number") continue;
    rows.push({
      id: record.id,
      version: record.version,
      is_active: record.is_active === true,
      archived: record.archived === true,
      definition: record.definition,
    });
  }
  return rows;
}

function isDefinitionObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readVersionDetail(body: unknown): unknown | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.id !== "number" || typeof record.version !== "number") return null;
  const definition = record.definition;
  if (!isDefinitionObject(definition)) return null;
  return definition;
}

function readDraftDefinition(body: unknown): unknown | null {
  if (!body || typeof body !== "object" || !("definition" in body)) return null;
  const definition = (body as { definition?: unknown }).definition;
  return isDefinitionObject(definition) ? definition : null;
}

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${status})`;
}

function versionLabel(row: VersionRow): string {
  if (row.archived) return `v${row.version} · Archived`;
  if (row.is_active) return `v${row.version} (Active)`;
  return `v${row.version}`;
}

function buildOptions(versions: VersionRow[], draftAvailable: boolean): SnapshotOption[] {
  const sorted = [...versions].sort((left, right) => right.version - left.version);
  const options: SnapshotOption[] = sorted.map((row) => ({
    value: versionSelection(row.id),
    label: versionLabel(row),
  }));
  if (draftAvailable) {
    options.push({ value: DRAFT_SELECTION, label: "Current Draft" });
  }
  return options;
}

function resolveSelection(
  preferred: string | undefined,
  options: SnapshotOption[],
  fallback: string,
): string {
  if (preferred && options.some((option) => option.value === preferred)) return preferred;
  return fallback;
}

function defaultSelections(
  versions: VersionRow[],
  draftAvailable: boolean,
): { base: string; target: string } {
  const sorted = [...versions].sort((left, right) => right.version - left.version);
  if (sorted.length >= 2) {
    return {
      base: versionSelection(sorted[1].id),
      target: versionSelection(sorted[0].id),
    };
  }
  if (sorted.length === 1) {
    const only = versionSelection(sorted[0].id);
    return { base: only, target: draftAvailable ? DRAFT_SELECTION : only };
  }
  return { base: DRAFT_SELECTION, target: DRAFT_SELECTION };
}

export type VersionDiffDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskId: number;
  /** A `versionSelection(id)` or `DRAFT_SELECTION`. Falls back when absent. */
  initialBase?: string;
  initialTarget?: string;
};

export function VersionDiffDialog({
  open,
  onOpenChange,
  taskId,
  initialBase,
  initialTarget,
}: VersionDiffDialogProps) {
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [draftAvailable, setDraftAvailable] = useState(false);
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [metaLoading, setMetaLoading] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [metaToken, setMetaToken] = useState(0);
  const [baseValue, setBaseValue] = useState("");
  const [targetValue, setTargetValue] = useState("");
  const [leftDefinition, setLeftDefinition] = useState<unknown>(undefined);
  const [rightDefinition, setRightDefinition] = useState<unknown>(undefined);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailToken, setDetailToken] = useState(0);
  const [changedOnly, setChangedOnly] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const cacheRef = useRef<Map<string, unknown>>(new Map());
  const initializedRef = useRef(false);
  const detailSeqRef = useRef(0);

  // Reset per-open state and load the snapshot list plus the saved draft.
  useEffect(() => {
    cacheRef.current = new Map();
    initializedRef.current = false;
    detailSeqRef.current += 1;
    let cancelled = false;

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      setVersions([]);
      setDraftAvailable(false);
      setMetaLoaded(false);
      setMetaError(null);
      setBaseValue("");
      setTargetValue("");
      setLeftDefinition(undefined);
      setRightDefinition(undefined);
      setDetailLoading(false);
      setDetailError(null);
      setChangedOnly(true);
      setCollapsed(new Set());
      if (!open) {
        setMetaLoading(false);
        return;
      }
      setMetaLoading(true);
      void loadMeta();
    }, 0);

    async function loadMeta() {
      if (isSessionEnding()) {
        setMetaLoading(false);
        setMetaError("Your session is ending. Sign in again to compare versions.");
        return;
      }
      try {
        const [versionResponse, draftResponse] = await Promise.all([
          apiFetch(`/dags/${taskId}/versions`),
          apiFetch(`/dags/${taskId}/draft`),
        ]);
        const versionBody: unknown = await versionResponse.json().catch(() => null);
        const draftBody: unknown = await draftResponse.json().catch(() => null);
        if (cancelled) return;
        if (!versionResponse.ok) {
          setMetaError(explain(versionBody, versionResponse.status));
          return;
        }
        const rows = readVersionRows(versionBody);
        if (!rows) {
          setMetaError("Version list has an unexpected format");
          return;
        }
        let hasDraft = false;
        if (draftResponse.ok) {
          const draftDefinition = readDraftDefinition(draftBody);
          if (draftDefinition !== null) {
            cacheRef.current.set(DRAFT_SELECTION, draftDefinition);
            hasDraft = true;
          }
        }
        setVersions(rows);
        setDraftAvailable(hasDraft);
        setMetaLoaded(true);
      } catch (cause: unknown) {
        if (cancelled) return;
        setMetaError(cause instanceof Error ? cause.message : "Request failed");
      } finally {
        if (!cancelled) setMetaLoading(false);
      }
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, taskId, metaToken]);

  const options = useMemo(
    () => buildOptions(versions, draftAvailable),
    [versions, draftAvailable],
  );
  const hasComparison = options.length >= 2;

  // Pick the initial Base/Target once the snapshot list is loaded.
  useEffect(() => {
    if (!open || !metaLoaded || initializedRef.current) return;
    initializedRef.current = true;
    const fallback = defaultSelections(versions, draftAvailable);
    setBaseValue(resolveSelection(initialBase, options, fallback.base));
    setTargetValue(resolveSelection(initialTarget, options, fallback.target));
  }, [open, metaLoaded, versions, draftAvailable, options, initialBase, initialTarget]);

  // Fetch each side's full definition on demand. The draft often already
  // sits in the cache from the list load; published versions use the detail
  // endpoint so the list payload is not needed for the diff itself.
  useEffect(() => {
    if (!open || !metaLoaded || !hasComparison) return;
    if (baseValue === "" || targetValue === "") return;
    let cancelled = false;
    const seq = detailSeqRef.current + 1;
    detailSeqRef.current = seq;

    async function fetchSide(value: string): Promise<unknown> {
      if (cacheRef.current.has(value)) return cacheRef.current.get(value);
      if (value === DRAFT_SELECTION) {
        const response = await apiFetch(`/dags/${taskId}/draft`);
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) throw new Error(explain(body, response.status));
        const definition = readDraftDefinition(body);
        if (definition === null) throw new Error("The server returned no saved draft.");
        cacheRef.current.set(value, definition);
        return definition;
      }
      const versionId = parseVersionSelection(value);
      if (versionId === null) throw new Error("Unknown snapshot selection.");
      const response = await apiFetch(`/dags/${taskId}/versions/${versionId}`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) throw new Error(explain(body, response.status));
      const definition = readVersionDetail(body);
      if (definition === null) throw new Error("Version detail has an unexpected format.");
      cacheRef.current.set(value, definition);
      return definition;
    }

    if (cacheRef.current.has(baseValue) && cacheRef.current.has(targetValue)) {
      setLeftDefinition(cacheRef.current.get(baseValue));
      setRightDefinition(cacheRef.current.get(targetValue));
      setDetailLoading(false);
      setDetailError(null);
      return;
    }

    setDetailLoading(true);
    setDetailError(null);
    Promise.all([fetchSide(baseValue), fetchSide(targetValue)])
      .then(([left, right]) => {
        if (cancelled || detailSeqRef.current !== seq) return;
        setLeftDefinition(left);
        setRightDefinition(right);
        setDetailLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled || detailSeqRef.current !== seq) return;
        setDetailError(cause instanceof Error ? cause.message : "Request failed");
        setDetailLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, metaLoaded, hasComparison, baseValue, targetValue, taskId, detailToken]);

  function changeBase(next: string) {
    if (next === baseValue) return;
    setBaseValue(next);
    setDetailLoading(true);
    setDetailError(null);
    setCollapsed(new Set());
  }

  function changeTarget(next: string) {
    if (next === targetValue) return;
    setTargetValue(next);
    setDetailLoading(true);
    setDetailError(null);
    setCollapsed(new Set());
  }

  function retry() {
    if (metaError) {
      setMetaError(null);
      setMetaToken((value) => value + 1);
      return;
    }
    setDetailError(null);
    setDetailLoading(true);
    setDetailToken((value) => value + 1);
  }

  function toggleNode(nodeId: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  const loading = metaLoading || detailLoading;
  const error = metaError ?? detailError;
  const diff = useMemo(() => {
    if (loading || error || !metaLoaded || !hasComparison) return null;
    if (leftDefinition === undefined || rightDefinition === undefined) return null;
    return diffDefinitions(leftDefinition, rightDefinition);
  }, [loading, error, metaLoaded, hasComparison, leftDefinition, rightDefinition]);

  const summary = diff?.summary;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="version-diff-dialog"
        className="w-[min(74rem,calc(100vw-2rem))] max-w-[min(74rem,calc(100vw-2rem))] gap-3 p-5"
      >
        <DialogHeader>
          <DialogTitle>Compare versions</DialogTitle>
          <DialogDescription>
            Compare any two published snapshots, or diff the saved draft against the active version.
          </DialogDescription>
        </DialogHeader>

        <div className="grid shrink-0 gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs font-medium text-fg-secondary">
            Base
            <select
              aria-label="Base version"
              value={baseValue}
              onChange={(event) => changeBase(event.target.value)}
              disabled={metaLoading || options.length === 0}
              className="h-9 w-full rounded-md border border-border bg-surface px-2.5 text-sm text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {options.length === 0 ? <option value="">No snapshots</option> : null}
              {options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-fg-secondary">
            Target
            <select
              aria-label="Target version"
              value={targetValue}
              onChange={(event) => changeTarget(event.target.value)}
              disabled={metaLoading || options.length === 0}
              className="h-9 w-full rounded-md border border-border bg-surface px-2.5 text-sm text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {options.length === 0 ? <option value="">No snapshots</option> : null}
              {options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {summary ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/60 px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              <span data-testid="version-diff-summary" className="font-mono text-foreground">
                +{summary.added} added · -{summary.removed} removed · ~{summary.modified} modified
                nodes · ±{summary.edgeChanges} edges
              </span>
              {summary.taskChanges > 0 ? (
                <span data-testid="version-diff-task-summary" className="text-fg-muted">
                  · {summary.taskChanges} task {summary.taskChanges === 1 ? "setting" : "settings"}
                </span>
              ) : null}
            </div>
            <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-xs text-fg-secondary">
              <input
                type="checkbox"
                checked={changedOnly}
                onChange={(event) => setChangedOnly(event.target.checked)}
                className="size-3.5 cursor-pointer accent-primary"
              />
              Changed only
            </label>
          </div>
        ) : null}

        <DialogBody className="min-h-[12rem] space-y-4 pr-1" aria-busy={loading ? "true" : undefined}>
          {error ? (
            <div
              role="alert"
              data-testid="version-diff-error"
              className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-3 text-sm text-destructive"
            >
              <span className="flex items-center gap-2">
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                {error}
              </span>
              <Button size="sm" variant="outline" onClick={retry}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                Retry
              </Button>
            </div>
          ) : null}

          {loading && !error ? (
            <div
              role="status"
              data-testid="version-diff-loading"
              className="flex items-center gap-2 px-1 py-8 text-sm text-fg-muted"
            >
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              Loading comparison…
            </div>
          ) : null}

          {!loading && !error && metaLoaded && !hasComparison ? (
            <div
              data-testid="version-diff-unavailable"
              className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-fg-muted"
            >
              Nothing to compare yet. Publish another version or save draft changes first.
            </div>
          ) : null}

          {!loading && !error && diff ? (
            diff.identical ? (
              <div
                data-testid="version-diff-empty"
                className="flex flex-col items-center gap-1 rounded-lg border border-dashed border-border px-4 py-10 text-center"
              >
                <span className="mb-1 inline-flex size-9 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                  <Check className="size-4" aria-hidden="true" />
                </span>
                <p className="text-sm font-semibold text-foreground">No differences</p>
                <p className="text-xs text-fg-muted">
                  These two snapshots have identical definitions.
                </p>
              </div>
            ) : (
              <>
                <TaskChanges diff={diff} changedOnly={changedOnly} />
                <NodeChanges
                  nodes={diff.nodes}
                  changedOnly={changedOnly}
                  collapsed={collapsed}
                  onToggle={toggleNode}
                />
                <EdgeChanges
                  edges={diff.edges}
                  changedOnly={changedOnly}
                  added={diff.summary.addedEdges}
                  removed={diff.summary.removedEdges}
                />
              </>
            )
          ) : null}
        </DialogBody>

        <DialogFooter>
          <DialogClose asChild>
            <Button size="sm" variant="outline">
              Close
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StatusBadge({ status }: { status: NodeDiffStatus | SchemaChangeStatus }) {
  const tone =
    status === "added"
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : status === "removed"
        ? "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300"
        : status === "modified"
          ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
          : "border-border bg-surface-2 text-fg-muted";
  const label =
    status === "added"
      ? "Added"
      : status === "removed"
        ? "Removed"
        : status === "modified"
          ? "Modified"
          : "Unchanged";
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-full border px-1.5 text-[10px] font-semibold uppercase tracking-wide",
        tone,
      )}
    >
      {label}
    </span>
  );
}

function LineDiff({ lines }: { lines: DiffLine[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-md border border-border bg-surface font-mono text-[11px] leading-5">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((line, index) => (
            <tr
              key={`${index}-${line.type}-${line.leftLine ?? "x"}-${line.rightLine ?? "y"}`}
              data-line-type={line.type}
              className={cn(
                line.type === "add" &&
                  "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
                line.type === "remove" && "bg-red-500/10 text-red-800 dark:text-red-300",
                line.type === "same" && "text-fg-secondary",
              )}
            >
              <td className="w-9 select-none border-r border-border/60 px-1.5 text-right align-top text-fg-muted tabular-nums">
                {line.leftLine ?? ""}
              </td>
              <td className="w-9 select-none border-r border-border/60 px-1.5 text-right align-top text-fg-muted tabular-nums">
                {line.rightLine ?? ""}
              </td>
              <td className="w-5 select-none px-1 text-center align-top font-semibold">
                {line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}
              </td>
              <td className="whitespace-pre px-2 align-top">{line.text === "" ? " " : line.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FieldDiffBlock({ diff, testId }: { diff: FieldDiff; testId?: string }) {
  return (
    <div
      data-testid={testId}
      data-field-path={diff.path}
      className="space-y-1 rounded-lg border border-border bg-surface"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
        <code className="font-mono font-semibold text-foreground">{diff.label}</code>
        <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-fg-muted">
          {diff.kind === "lines" ? "text" : "JSON"}
        </span>
        {diff.masked ? (
          <span className="text-[10px] font-medium text-amber-700 dark:text-amber-300">
            secret value hidden
          </span>
        ) : null}
      </div>
      <div className="px-3 pb-3">
        <LineDiff lines={diff.lines} />
      </div>
    </div>
  );
}

function TaskChanges({
  diff,
  changedOnly,
}: {
  diff: ReturnType<typeof diffDefinitions>;
  changedOnly: boolean;
}) {
  const variables = diff.variables.filter(
    (variable) => !changedOnly || variable.status !== "unchanged",
  );
  const inputs = diff.inputs.filter((input) => !changedOnly || input.status !== "unchanged");
  if (variables.length + inputs.length + diff.taskFields.length === 0) return null;

  return (
    <section data-testid="version-diff-task-changes" className="space-y-2">
      <SectionTitle title="Task settings" count={diff.summary.taskChanges} />
      <div className="space-y-2">
        {variables.map((variable) => (
          <VariableRow key={`variable-${variable.name}`} variable={variable} />
        ))}
        {inputs.map((input) => (
          <InputRow key={`input-${input.name}`} input={input} />
        ))}
        {diff.taskFields.map((field) => (
          <FieldDiffBlock key={field.path} diff={field} testId={`diff-task-field-${field.path}`} />
        ))}
      </div>
    </section>
  );
}

function VariableRow({ variable }: { variable: VariableDiff }) {
  return (
    <div
      data-testid={`diff-variable-${variable.name}`}
      data-status={variable.status}
      className="overflow-hidden rounded-lg border border-border bg-surface"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <StatusBadge status={variable.status} />
        <span className="text-[10px] uppercase tracking-wide text-fg-muted">Variable</span>
        <code className="font-mono text-xs font-semibold text-foreground">{variable.name}</code>
        {variable.masked ? (
          <span className="text-[10px] font-medium text-amber-700 dark:text-amber-300">
            secret value hidden
          </span>
        ) : null}
      </div>
      {variable.status !== "unchanged" ? (
        <div className="px-3 pb-3">
          <LineDiff lines={variable.lines} />
        </div>
      ) : null}
    </div>
  );
}

function InputRow({ input }: { input: InputDiff }) {
  return (
    <div
      data-testid={`diff-input-${input.name}`}
      data-status={input.status}
      className="overflow-hidden rounded-lg border border-border bg-surface"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <StatusBadge status={input.status} />
        <span className="text-[10px] uppercase tracking-wide text-fg-muted">Input field</span>
        <code className="font-mono text-xs font-semibold text-foreground">{input.name}</code>
      </div>
      {input.status === "modified" && input.fields.length > 0 ? (
        <div className="space-y-2 px-3 pb-3">
          {input.fields.map((field) => (
            <FieldDiffBlock key={field.path} diff={field} />
          ))}
        </div>
      ) : input.status !== "unchanged" ? (
        <div className="px-3 pb-3">
          <LineDiff lines={input.lines} />
        </div>
      ) : null}
    </div>
  );
}

function NodeChanges({
  nodes,
  changedOnly,
  collapsed,
  onToggle,
}: {
  nodes: NodeDiff[];
  changedOnly: boolean;
  collapsed: Set<string>;
  onToggle: (nodeId: string) => void;
}) {
  const visible = nodes.filter((node) => !changedOnly || node.status !== "unchanged");
  if (visible.length === 0) return null;
  const changed = nodes.filter((node) => node.status !== "unchanged").length;
  return (
    <section data-testid="version-diff-nodes" className="space-y-2">
      <SectionTitle title="Nodes" count={changedOnly ? changed : nodes.length} />
      <div className="space-y-2">
        {visible.map((node) => (
          <NodeRow
            key={node.id}
            node={node}
            expanded={node.status !== "unchanged" && !collapsed.has(node.id)}
            onToggle={() => onToggle(node.id)}
          />
        ))}
      </div>
    </section>
  );
}

function NodeRow({
  node,
  expanded,
  onToggle,
}: {
  node: NodeDiff;
  expanded: boolean;
  onToggle: () => void;
}) {
  const expandable = node.status !== "unchanged";
  return (
    <div
      data-testid={`diff-node-${node.id}`}
      data-status={node.status}
      className="overflow-hidden rounded-lg border border-border bg-surface"
    >
      <button
        type="button"
        onClick={expandable ? onToggle : undefined}
        aria-expanded={expandable ? expanded : undefined}
        disabled={!expandable}
        className={cn(
          "flex w-full items-center gap-2 px-3 py-2 text-left",
          expandable && "cursor-pointer hover:bg-surface-2/60",
        )}
      >
        {expandable ? (
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-fg-muted transition-transform",
              expanded && "rotate-90",
            )}
            aria-hidden="true"
          />
        ) : (
          <span className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <StatusBadge status={node.status} />
        <span className="truncate text-sm font-medium text-foreground">{node.label}</span>
        <code className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-muted">
          {node.id}
        </code>
        <span className="ml-auto shrink-0 text-[11px] text-fg-muted">{node.operator}</span>
      </button>
      {expandable && expanded ? (
        <div className="space-y-2 border-t border-border px-3 py-3">
          {node.status === "modified" ? (
            node.fields.map((field) => (
              <FieldDiffBlock key={field.path} diff={field} />
            ))
          ) : (
            <LineDiff lines={node.snapshotLines} />
          )}
        </div>
      ) : null}
    </div>
  );
}

function EdgeChanges({
  edges,
  changedOnly,
  added,
  removed,
}: {
  edges: ReturnType<typeof diffDefinitions>["edges"];
  changedOnly: boolean;
  added: number;
  removed: number;
}) {
  const visible = edges.filter((edge) => !changedOnly || edge.status !== "unchanged");
  if (visible.length === 0) return null;
  return (
    <section data-testid="version-diff-edges" className="space-y-2">
      <SectionTitle
        title={`Edges · +${added} / -${removed}`}
        count={changedOnly ? edges.filter((edge) => edge.status !== "unchanged").length : edges.length}
      />
      <div className="overflow-hidden rounded-lg border border-border bg-surface">
        {visible.map((edge, index) => (
          <div
            key={edge.key}
            data-testid={`diff-edge-${index}`}
            data-status={edge.status}
            className={cn(
              "flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs last:border-b-0",
              edge.status === "added" && "bg-emerald-500/10",
              edge.status === "removed" && "bg-red-500/10",
            )}
          >
            <span
              className={cn(
                "w-3 text-center font-mono text-sm font-bold",
                edge.status === "added" && "text-emerald-700 dark:text-emerald-300",
                edge.status === "removed" && "text-red-700 dark:text-red-300",
                edge.status === "unchanged" && "text-fg-muted",
              )}
              aria-hidden="true"
            >
              {edge.status === "added" ? "+" : edge.status === "removed" ? "-" : "·"}
            </span>
            <code className="font-mono text-foreground">{edge.display}</code>
            <span className="ml-auto">
              <StatusBadge status={edge.status} />
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function SectionTitle({ title, count }: { title: string; count: number }) {
  return (
    <div className="flex items-center gap-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted">{title}</h3>
      <span className="rounded-full bg-surface-2 px-1.5 text-[10px] font-medium text-fg-muted">
        {count}
      </span>
    </div>
  );
}
