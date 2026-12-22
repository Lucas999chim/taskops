import type { NodeOperator } from "@/lib/dagDefinition";

/**
 * Semantic accent per operator type. The same hue is used for the node stripe,
 * the type badge and the icon so a glance is enough to recognise the node.
 */
const OPERATOR_ACCENTS: Record<NodeOperator, string> = {
  start: "#10b981",
  bash: "#8b5cf6",
  python: "#f59e0b",
  python_branch: "#d97706",
  python_sensor: "#b45309",
  ssh: "#06b6d4",
  sql_execute: "#3b82f6",
  sql_check: "#2563eb",
  sql_branch: "#c2410c",
  sql_export: "#0ea5e9",
  file_import: "#0e7490",
  file_compress: "#92400e",
  timedelta: "#64748b",
  branch: "#f97316",
  short_circuit: "#65a30d",
  empty: "#737373",
  http: "#6366f1",
  http_sensor: "#0284c7",
  sftp: "#14b8a6",
  sftp_sensor: "#84cc16",
  sql_sensor: "#0f766e",
  external_task_sensor: "#7e22ce",
  send_email: "#ec4899",
  trigger_task: "#be123c",
};

const CUSTOM_ACCENTS = [
  "#0d9488",
  "#7c3aed",
  "#a21caf",
  "#0369a1",
  "#4d7c0f",
  "#9333ea",
  "#155e75",
  "#9f1239",
];

/** Stable, readable colour for a custom plugin id so it is not all grey. */
function customAccent(operator: string): string {
  let hash = 0;
  for (let index = 0; index < operator.length; index += 1) {
    hash = (hash * 31 + operator.charCodeAt(index)) >>> 0;
  }
  return CUSTOM_ACCENTS[hash % CUSTOM_ACCENTS.length];
}

export function operatorAccent(
  operator: string,
  kind?: "standard" | "branch" | "sensor" | null,
): string {
  const builtin = OPERATOR_ACCENTS[operator as NodeOperator];
  if (builtin) return builtin;
  // Custom branch operators select downstream nodes like `python_branch`, so
  // they share its amber branch accent instead of the per-id custom hue.
  if (kind === "branch") return OPERATOR_ACCENTS.python_branch;
  return customAccent(operator);
}

/** Compact duration for a node badge, e.g. `820ms`, `4.2s`, `2m 08s`. */
export function formatShortDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "—";
  if (milliseconds < 1000) return `${Math.round(milliseconds)}ms`;
  const seconds = milliseconds / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${String(rest).padStart(2, "0")}s`;
}
