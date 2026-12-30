/** Shared formatting and parsing for manual Mark Success indicators. */

import { formatInMacau } from "@/lib/runDisplay";

export type ManualMarkScope = "run" | "nodes" | "both";

export type ManualMarkNode = {
  node_id: string;
  marked_by: string;
  marked_at: string | null;
};

export type ManualMarks = {
  is_marked_success: boolean;
  scope: ManualMarkScope | null;
  marked_nodes_count: number;
  actors: string[];
  latest_marked_at: string | null;
  nodes?: ManualMarkNode[];
};

function readScope(value: unknown): ManualMarkScope | null {
  return value === "run" || value === "nodes" || value === "both" ? value : null;
}

function readNodes(value: unknown): ManualMarkNode[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const nodes: ManualMarkNode[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.node_id !== "string" || typeof row.marked_by !== "string") continue;
    nodes.push({
      node_id: row.node_id,
      marked_by: row.marked_by,
      marked_at: typeof row.marked_at === "string" ? row.marked_at : null,
    });
  }
  return nodes;
}

export function readManualMarks(value: unknown): ManualMarks | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.is_marked_success !== "boolean") return null;
  const actors = Array.isArray(row.actors)
    ? row.actors.filter((actor): actor is string => typeof actor === "string" && actor !== "")
    : [];
  const parsed: ManualMarks = {
    is_marked_success: row.is_marked_success,
    scope: readScope(row.scope),
    marked_nodes_count:
      typeof row.marked_nodes_count === "number" && Number.isFinite(row.marked_nodes_count)
        ? Math.max(0, Math.trunc(row.marked_nodes_count))
        : 0,
    actors,
    latest_marked_at: typeof row.latest_marked_at === "string" ? row.latest_marked_at : null,
  };
  const nodes = readNodes(row.nodes);
  if (nodes !== undefined) parsed.nodes = nodes;
  return parsed;
}

export function singleNodeManualMarks(
  nodeId: string,
  markedBy: string | null | undefined,
  markedAt: string | null | undefined,
): ManualMarks | null {
  if (!markedBy) return null;
  const at = markedAt ?? null;
  return {
    is_marked_success: true,
    scope: "nodes",
    marked_nodes_count: 1,
    actors: [markedBy],
    latest_marked_at: at,
    nodes: [{ node_id: nodeId, marked_by: markedBy, marked_at: at }],
  };
}

/** Compact actor list with the >3 display cap (`alice, bob +2`). */
export function formatMarkActors(actors: readonly string[]): string {
  const unique: string[] = [];
  for (const actor of actors) {
    if (actor && !unique.includes(actor)) unique.push(actor);
  }
  if (unique.length === 0) return "";
  if (unique.length > 3) {
    return `${unique.slice(0, 2).join(", ")} +${unique.length - 2}`;
  }
  return unique.join(", ");
}

function markTime(value: string | null | undefined): string {
  return formatInMacau(value ?? null);
}

function markCount(manual: ManualMarks): number {
  if (manual.marked_nodes_count > 0) return manual.marked_nodes_count;
  return manual.nodes?.length ?? 0;
}

function markedActors(manual: ManualMarks): string[] {
  if (manual.actors.length > 0) return manual.actors;
  return manual.nodes?.map((node) => node.marked_by) ?? [];
}

/** Tooltip copy for the amber Manual badge, shared by every view. */
export function manualMarkTooltip(manual: ManualMarks | null | undefined): string | null {
  if (!manual?.is_marked_success) return null;
  const actors = markedActors(manual);
  const time = markTime(manual.latest_marked_at);
  const count = markCount(manual);
  const scope = manual.scope;

  if (scope === "run") {
    return `Marked run success by ${actors[0] ?? "—"} · ${time}`;
  }
  if (scope === "both") {
    const runActor = actors[0] ?? "—";
    const others = actors.slice(1);
    const nodeNote =
      count > 0
        ? ` · ${count} node${count === 1 ? "" : "s"} marked${
            others.length > 0 ? ` by ${formatMarkActors(others)}` : ""
          }`
        : "";
    return `Marked run success by ${runActor} · ${time}${nodeNote}`;
  }
  if (actors.length > 1) {
    return `Marked (${count} node${count === 1 ? "" : "s"}) · ${formatMarkActors(actors)} · latest ${time}`;
  }
  if (actors.length === 1) {
    const nodeNote = count > 1 ? ` (${count} nodes)` : "";
    return `Marked by ${actors[0]}${nodeNote} · ${time}`;
  }
  return `Marked · ${time}`;
}

/** Clean run-detail header pill label (no per-node detail, no internal wording). */
export function runMarkHeaderLabel(manual: ManualMarks | null | undefined): string | null {
  if (!manual?.is_marked_success) return null;
  const actors = markedActors(manual);
  const count = markCount(manual);
  const time = markTime(manual.latest_marked_at);
  if ((manual.scope === "run" || manual.scope === "both") && actors.length > 0) {
    const nodeNote =
      manual.scope === "both" && count > 0
        ? ` (+${count} node${count === 1 ? "" : "s"})`
        : "";
    return `Marked by ${actors[0]}${nodeNote} · ${time}`;
  }
  if (actors.length > 1) {
    return `Marked (${count} node${count === 1 ? "" : "s"}) · ${formatMarkActors(actors)}`;
  }
  if (actors.length === 1) {
    const nodeNote = count > 1 ? ` (${count} nodes)` : "";
    return `Marked by ${actors[0]}${nodeNote} · ${time}`;
  }
  return `Marked · ${time}`;
}

/** Short actor summary used in dashboard dot hover text. */
export function markedRunSummary(manual: ManualMarks | null | undefined): string {
  const actors = manual ? markedActors(manual) : [];
  if (actors.length === 0) return "Marked";
  return `Marked by ${formatMarkActors(actors)}`;
}

type RunMiniMarkFields = {
  status?: string;
  is_marked_success?: boolean;
  marked_success_actors?: string[];
  marked_success_at?: string | null;
  manual_marks?: unknown;
};

/** Dashboard recent run summary -> ManualMarks, tolerating missing summary fields. */
export function runMiniManualMarks(run: RunMiniMarkFields | null | undefined): ManualMarks | null {
  if (!run) return null;
  const parsed = readManualMarks(run.manual_marks);
  if (parsed) return parsed;
  if (run.is_marked_success !== true) return null;
  return {
    is_marked_success: true,
    scope: "run",
    marked_nodes_count: 0,
    actors: Array.isArray(run.marked_success_actors) ? run.marked_success_actors : [],
    latest_marked_at: run.marked_success_at ?? null,
  };
}
