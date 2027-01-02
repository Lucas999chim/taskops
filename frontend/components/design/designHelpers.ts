import type { Edge } from "@xyflow/react";
import type { CanvasHint } from "@/components/DesignCanvas";
import { parseVersionOption, type VersionOption } from "@/lib/activeVersion";
import type { NodeValidationIssue } from "@/lib/dagDefinition";
import { operatorLabel } from "@/lib/dagDefinition";
import { canvasSignature, flowFromDefinition, type OperatorFlowNode } from "@/lib/dagFlow";
import { designLockRejection } from "@/lib/designLease";
import { configValue, type OperatorCatalogEntry } from "@/lib/operatorCatalog";
import type { TaskVariable } from "@/lib/runInputs";

export const CANVAS_VERSION = "canvas";

export const EMPTY_CANVAS_HINT: CanvasHint = {
  title: "Start here",
  steps: [
    "Click an operator in the left palette to add it",
    "Drag from Start to connect, then select a node to configure",
    "Publish, then open the task to run it or change settings",
  ],
};

export type VersionChoice = number | typeof CANVAS_VERSION;

export type PublishNotice = { version: number; id: number | null; isActive: boolean };

export type CanvasSnapshot = {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
  selectedId: string | null;
};

export type VersionRow = VersionOption & {
  definition: unknown;
};

export type SettingsTab = "general" | "schedule" | "alerts";

export type SettingsBaseline = {
  name: string;
  description: string;
  concurrency: number;
  folderId: number | null;
};

export type FolderOption = {
  id: number;
  name: string;
  can_create_task?: boolean;
};

export type PendingSettingsAction =
  | { kind: "close"; from: SettingsTab }
  | { kind: "access"; from: SettingsTab }
  | { kind: "switch"; from: SettingsTab; tab: SettingsTab };

export function paramMissing(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}

export function pluginRequiredIssues(
  node: OperatorFlowNode,
  entry: OperatorCatalogEntry,
): NodeValidationIssue[] {
  const issues: NodeValidationIssue[] = [];
  for (const param of entry.params) {
    if (!param.required) continue;
    const value = configValue(node.data.config, param);
    if (paramMissing(value)) {
      issues.push({
        nodeId: node.id,
        field: param.name,
        tab: "config",
        message: `${param.label} is required.`,
      });
    }
  }
  return issues;
}

export function nodeDisplayName(node: OperatorFlowNode): string {
  return node.data.displayName?.trim() || operatorLabel(node.data.operator) || node.id;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.closest(".cm-editor, [contenteditable='true'], [role='textbox']") !== null;
}

export function pointerIsOver(element: HTMLElement, event: WheelEvent): boolean {
  const box = element.getBoundingClientRect();
  return (
    event.clientX >= box.left &&
    event.clientX < box.right &&
    event.clientY >= box.top &&
    event.clientY < box.bottom
  );
}

export function scrollableField(
  target: EventTarget | null,
  sidebar: HTMLElement,
  event: WheelEvent,
): Element | null {
  let node: Node | null = target instanceof Node ? target : null;
  if (node instanceof Text) node = node.parentElement;
  while (node instanceof Element && node !== sidebar) {
    if (sidebar.contains(node) && elementCanScroll(node, event.deltaX, event.deltaY)) return node;
    node = node.parentElement;
  }
  return null;
}

function elementCanScroll(element: Element, deltaX: number, deltaY: number): boolean {
  const style = getComputedStyle(element);
  const scrollsY = style.overflowY === "auto" || style.overflowY === "scroll" || style.overflowY === "overlay";
  const scrollsX = style.overflowX === "auto" || style.overflowX === "scroll" || style.overflowX === "overlay";
  if (scrollsY && deltaY > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1) return true;
  if (scrollsY && deltaY < 0 && element.scrollTop > 0) return true;
  if (scrollsX && deltaX > 0 && element.scrollLeft + element.clientWidth < element.scrollWidth - 1) return true;
  if (scrollsX && deltaX < 0 && element.scrollLeft > 0) return true;
  return false;
}

export function designDescription(
  loading: boolean,
  version: number | null,
  failed: boolean,
  dirty: boolean,
): string {
  if (loading) return "Loading the canvas.";
  if (failed && version === null) return "The canvas could not be loaded.";
  if (dirty) {
    return "Draft has changes not yet saved. Test Draft and Dry Run use this canvas, not a published version.";
  }
  if (version === null) {
    return "Draft only. Publish a version before a formal run or a schedule.";
  }
  return `Draft is saved. Active version is v${version}. Pick a version above to view it read-only.`;
}

export function signatureOf(definition: unknown): string {
  const flow = flowFromDefinition(definition);
  return canvasSignature(flow.nodes, flow.edges, flow.variables);
}

export function runsCurrentCanvas(dirty: boolean, versionChoice: VersionChoice): boolean {
  return dirty || versionChoice === CANVAS_VERSION;
}

export function parseDraftDefinition(body: unknown): unknown | null {
  if (!body || typeof body !== "object" || !("definition" in body)) return null;
  const definition = (body as { definition: unknown }).definition;
  if (!definition || typeof definition !== "object") return null;
  return definition;
}

export function parseWorkdirRoot(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("workdir_root" in body)) return null;
  const root = (body as { workdir_root: unknown }).workdir_root;
  return typeof root === "string" && root !== "" ? root : null;
}

export function parseVersionRows(body: unknown): VersionRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: VersionRow[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") continue;
    const parsed = parseVersionOption(item);
    if (!parsed) continue;
    const definition = (item as { definition?: unknown }).definition;
    rows.push({ ...parsed, definition });
  }
  return rows;
}

export function liveVersionId(rows: VersionRow[], choice: VersionChoice): number | null {
  if (choice === CANVAS_VERSION) return null;
  const row = rows.find((item) => item.id === choice);
  if (!row || row.archived) return null;
  return row.id;
}

export function parseSavedTaskSettings(body: unknown, fallback: SettingsBaseline): SettingsBaseline {
  if (!body || typeof body !== "object") return fallback;
  const row = body as Record<string, unknown>;
  return {
    name: typeof row.name === "string" ? row.name : fallback.name,
    description: typeof row.description === "string" ? row.description : "",
    concurrency: typeof row.concurrency === "number" ? row.concurrency : fallback.concurrency,
    folderId:
      "folder_id" in row
        ? typeof row.folder_id === "number"
          ? row.folder_id
          : null
        : fallback.folderId,
  };
}

export function explain(body: unknown, status: number): string {
  const locked = designLockRejection(body);
  if (locked) return locked;
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    if (body.detail === "empty graph" || body.detail === "empty graph cannot be published") {
      return "An empty graph cannot be published, debugged, or used for a Dry run";
    }
    if (body.detail === "version is archived") return "This version is archived and cannot be selected";
    if (body.detail === "version not found") return "Version not found";
    if (body.detail === "start node cannot be try-run") return "The start node cannot be a Try run";
    if (body.detail === "node not found") return "This node is not in the selected version";
    if (body.detail === "node is not an operator") return "This node is not an operator that can be a Try run";
    return body.detail;
  }
  return `Request failed (${status})`;
}
