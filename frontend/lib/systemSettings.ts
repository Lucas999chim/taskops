/** Parsing helpers for the server-wide switches in Admin → Folders and System Health. */

export function readExamplesSetting(body: unknown): boolean | null {
  if (!body || typeof body !== "object") return null;
  const value = (body as { show_builtin_examples?: unknown }).show_builtin_examples;
  return typeof value === "boolean" ? value : null;
}

export function examplesToggleMessage(show: boolean): string {
  return show
    ? "Built-in examples are visible again"
    : "Built-in examples are hidden from task lists";
}

export const SCHEDULER_REASON_MAX_CHARS = 240;

export type SchedulerMaintenanceState = {
  paused: boolean;
  reason: string;
  paused_by: string | null;
  paused_at: string | null;
  block_manual_triggers: boolean;
};

export const DEFAULT_SCHEDULER_MAINTENANCE: SchedulerMaintenanceState = {
  paused: false,
  reason: "",
  paused_by: null,
  paused_at: null,
  block_manual_triggers: false,
};

export function readSchedulerMaintenance(body: unknown): SchedulerMaintenanceState | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (typeof record.paused !== "boolean") return null;
  return {
    paused: record.paused,
    reason: typeof record.reason === "string" ? record.reason.slice(0, SCHEDULER_REASON_MAX_CHARS) : "",
    paused_by: typeof record.paused_by === "string" ? record.paused_by : null,
    paused_at: typeof record.paused_at === "string" ? record.paused_at : null,
    block_manual_triggers: record.block_manual_triggers === true,
  };
}

export function boundedSchedulerReason(value: string): string {
  return value.trim().slice(0, SCHEDULER_REASON_MAX_CHARS);
}

export function schedulerMaintenanceMessage(paused: boolean): string {
  return paused ? "Scheduled runs paused" : "Schedules resumed";
}

/**
 * The API stores `paused_at` as naive UTC ISO text (`utcnow().isoformat()`).
 * Treat a timestamp without an explicit offset as UTC so the banner time is
 * correct in every browser timezone.
 */
export function formatPausedAt(value: string | null | undefined): string {
  if (!value) return "";
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const parsed = new Date(hasZone ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString("en-US", { hour12: false });
}

export type OracleDriverMode = "thin" | "thick";

function oracleDriverModeValue(value: unknown): OracleDriverMode | null {
  return value === "thin" || value === "thick" ? value : null;
}

export function readOracleDriverMode(body: unknown): OracleDriverMode | null {
  if (!body || typeof body !== "object") return null;
  return oracleDriverModeValue((body as { oracle_driver_mode?: unknown }).oracle_driver_mode);
}

export type OracleDriverStatus = {
  mode: OracleDriverMode;
  workerMode: OracleDriverMode | null;
  mismatch: boolean;
};

export function readOracleDriverStatus(body: unknown): OracleDriverStatus | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const mode = oracleDriverModeValue(record.oracle_driver_mode);
  if (!mode) return null;
  return {
    mode,
    workerMode: oracleDriverModeValue(record.worker_oracle_driver_mode),
    mismatch: record.oracle_driver_mismatch === true,
  };
}

export function oracleDriverModeLabel(mode: OracleDriverMode): string {
  return mode === "thick" ? "Thick" : "Thin";
}

export function oracleDriverMismatchMessage(
  apiMode: OracleDriverMode | null | undefined,
  workerMode: OracleDriverMode | null | undefined,
): string {
  const api = apiMode ? oracleDriverModeLabel(apiMode) : "unknown";
  const worker = workerMode ? oracleDriverModeLabel(workerMode) : "a different";
  return `Oracle driver mismatch: the API runs in ${api} mode while active workers run in ${worker} mode. Set ORACLE_CLIENT_LIB_DIR identically on the API and every worker, then restart both.`;
}
