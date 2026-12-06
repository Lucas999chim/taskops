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
  ssh: "#06b6d4",
  sql_execute: "#3b82f6",
  sql_export: "#0ea5e9",
  timedelta: "#64748b",
  branch: "#f97316",
  http: "#6366f1",
  sftp: "#14b8a6",
  sftp_sensor: "#84cc16",
  send_email: "#ec4899",
};

export function operatorAccent(operator: string): string {
  return OPERATOR_ACCENTS[operator as NodeOperator] ?? "#64748b";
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
