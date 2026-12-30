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

const ORACLE_DRIVER_MODES: readonly OracleDriverMode[] = ["thin", "thick"];

function oracleDriverModeValue(value: unknown): OracleDriverMode | null {
  return value === "thin" || value === "thick" ? value : null;
}

function normalizeOracleDriverWorkerModes(
  workerMode: OracleDriverMode | null | undefined,
  workerModes?: readonly OracleDriverMode[] | null,
): OracleDriverMode[] {
  const present = new Set<OracleDriverMode>();
  for (const mode of workerModes ?? []) {
    const valid = oracleDriverModeValue(mode);
    if (valid) present.add(valid);
  }
  if (present.size === 0) {
    const fallback = oracleDriverModeValue(workerMode);
    if (fallback) present.add(fallback);
  }
  return ORACLE_DRIVER_MODES.filter((mode) => present.has(mode));
}

/** Read the map or list of active-worker driver modes returned by system health. */
export function readOracleDriverWorkerModes(value: unknown): OracleDriverMode[] {
  const entries: unknown[] = [];
  if (Array.isArray(value)) {
    entries.push(...value);
  } else if (value && typeof value === "object") {
    entries.push(...Object.values(value as Record<string, unknown>));
  }
  const present = new Set<OracleDriverMode>();
  for (const entry of entries) {
    const raw =
      entry && typeof entry === "object"
        ? (entry as { mode?: unknown }).mode
        : entry;
    const mode = oracleDriverModeValue(raw);
    if (mode) present.add(mode);
  }
  return ORACLE_DRIVER_MODES.filter((mode) => present.has(mode));
}

export function readOracleDriverMode(body: unknown): OracleDriverMode | null {
  if (!body || typeof body !== "object") return null;
  return oracleDriverModeValue((body as { oracle_driver_mode?: unknown }).oracle_driver_mode);
}

export type OracleDriverStatus = {
  mode: OracleDriverMode;
  workerMode: OracleDriverMode | null;
  workerModes: OracleDriverMode[];
  mismatch: boolean;
};

export function readOracleDriverStatus(body: unknown): OracleDriverStatus | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const mode = oracleDriverModeValue(record.oracle_driver_mode);
  if (!mode) return null;
  const listedWorkerModes = readOracleDriverWorkerModes(
    record.worker_oracle_driver_modes,
  );
  const workerModes = normalizeOracleDriverWorkerModes(
    oracleDriverModeValue(record.worker_oracle_driver_mode),
    listedWorkerModes,
  );
  const workerMode = workerModes.length === 1 ? workerModes[0] : null;
  const mismatch =
    record.oracle_driver_mismatch === true ||
    workerModes.some((worker) => worker !== mode);
  return { mode, workerMode, workerModes, mismatch };
}

export function oracleDriverModeLabel(mode: OracleDriverMode): string {
  return mode === "thick" ? "Thick" : "Thin";
}

/** Display label for active workers, e.g. "Thin", "Thick" or "Mixed (Thin + Thick)". */
export function oracleDriverWorkerLabel(
  workerMode: OracleDriverMode | null | undefined,
  workerModes?: readonly OracleDriverMode[] | null,
): string | null {
  const modes = normalizeOracleDriverWorkerModes(workerMode, workerModes);
  if (modes.length === 0) return null;
  if (modes.length === 1) return oracleDriverModeLabel(modes[0]);
  return `Mixed (${modes.map(oracleDriverModeLabel).join(" + ")})`;
}

export function oracleDriverMismatchMessage(
  apiMode: OracleDriverMode | null | undefined,
  workerMode: OracleDriverMode | null | undefined,
  workerModes?: readonly OracleDriverMode[] | null,
): string {
  const api = apiMode ? oracleDriverModeLabel(apiMode) : "unknown";
  const modes = normalizeOracleDriverWorkerModes(workerMode, workerModes);
  let worker: string;
  if (modes.length === 0) {
    worker = "a different mode";
  } else if (modes.length === 1) {
    worker = `${oracleDriverModeLabel(modes[0])} mode`;
  } else {
    worker = `mixed ${modes.map(oracleDriverModeLabel).join(" + ")} modes`;
  }
  return `Oracle driver mismatch: the API runs in ${api} mode while active workers run in ${worker}. Set ORACLE_CLIENT_LIB_DIR identically on the API and every worker, then restart both.`;
}
