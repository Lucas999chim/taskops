/** Pure helpers shared by the run detail canvas, log footer, and artifacts request. */

function joinItems(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Canvas hint copy that never mentions a detail the viewer cannot open.
 * Logs require `task.view_logs`, XCom requires `task.view_xcom`, and
 * artifacts require `task.download_artifacts`.
 */
export function runCanvasHint({
  selected,
  canViewLogs,
  canViewXcom,
  canDownloadArtifacts,
}: {
  selected: boolean;
  canViewLogs: boolean;
  canViewXcom: boolean;
  canDownloadArtifacts: boolean;
}): string {
  const items = [
    canViewLogs ? "logs" : null,
    canViewXcom ? "XCom" : null,
    canDownloadArtifacts ? "artifacts" : null,
  ].filter((item): item is string => item !== null);
  const prefix = canViewLogs ? "All logs below." : "Run output below.";
  if (selected) {
    return items.length === 0 ? "" : `Click a node to focus its ${joinItems(items)} below.`;
  }
  if (items.length === 0) return prefix;
  return `${prefix} Click a node to focus its ${joinItems(items)}.`;
}

/** Query one node's artifacts server-side so the 200-file cap is per node. */
export function runArtifactsPath(runId: string | number, nodeId: string | null): string {
  const base = `/runs/${encodeURIComponent(String(runId))}/artifacts`;
  return nodeId === null || nodeId === ""
    ? base
    : `${base}?node_id=${encodeURIComponent(nodeId)}`;
}

/**
 * Output-only mode must not leak the raw technical byte offset; report the
 * number of filtered lines instead. Technical mode keeps the byte count.
 */
export function logEndNote(
  view: "all" | "output",
  bytes: number,
  displayedText: string,
): string {
  if (view === "output") {
    const trimmed = displayedText.endsWith("\n")
      ? displayedText.slice(0, -1)
      : displayedText;
    const lines = trimmed === "" ? 0 : trimmed.split("\n").length;
    return `Read through the current end (${lines} filtered line${lines === 1 ? "" : "s"}).`;
  }
  return `Read through the current end (${bytes} bytes).`;
}
