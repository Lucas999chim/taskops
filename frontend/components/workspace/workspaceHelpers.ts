import type { TaskPermission } from "@/lib/session";
import type { ExplorerFolder, ExplorerTask } from "@/lib/taskWorkspace";

export type TaskRow = ExplorerTask & {
  concurrency: number;
  is_enabled?: boolean;
  published?: boolean;
  schedule_timezone?: string | null;
  schedule_next_run_at?: string | null;
  permissions?: TaskPermission[];
};

export const DISABLE_TASK_CONFIRM =
  "Disable this task? Runners won't see it, external API/triggers will be rejected, and schedules will pause.";

export type FolderRow = ExplorerFolder & { task_count?: number };

export type TaskSchedule = {
  enabled: boolean;
  cron: string | null;
  daily_time: string | null;
  timezone: string | null;
};

export type TaskDetail = {
  id: number;
  name: string;
  description: string | null;
  concurrency: number;
  is_enabled: boolean;
  published: boolean;
  folder_id: number | null;
  folder_name: string | null;
  permissions: TaskPermission[];
  schedule_enabled: boolean;
  schedule_next_run_at: string | null;
  schedule_timezone: string | null;
  latest_run: { id: number; status: string; created_at: string | null } | null;
};

export type WorkspaceTab = "run" | "history" | "design";

export type FolderDialogState =
  | { mode: "create" }
  | { mode: "rename"; folder: { id: number; name: string } }
  | null;

export const FOLDER_PAGE_SIZE = 10;
export const EXPLORER_WIDTH_KEY = "taskops.explorer.width";
export const EXPLORER_MIN_WIDTH = 200;
export const EXPLORER_DEFAULT_WIDTH = 260;

export function readTaskSchedule(body: unknown): TaskSchedule | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  return {
    enabled: record.enabled === true,
    cron: typeof record.cron === "string" ? record.cron : null,
    daily_time: typeof record.daily_time === "string" ? record.daily_time : null,
    timezone: typeof record.timezone === "string" ? record.timezone : null,
  };
}

export function scheduleLabel(schedule: TaskSchedule | null): string {
  if (!schedule || !schedule.enabled) return "Manual";
  const zone = schedule.timezone?.trim() || "UTC";
  if (schedule.cron) return `${schedule.cron} · ${zone}`;
  if (schedule.daily_time) return `Daily ${schedule.daily_time} · ${zone}`;
  return `Scheduled · ${zone}`;
}

/**
 * The explorer may never take more than 32% of the viewport, so the task
 * workspace always keeps a usable width even after a viewport shrink.
 */
export function explorerMaxWidth(): number {
  if (typeof window === "undefined") return 360;
  return Math.max(EXPLORER_MIN_WIDTH, Math.min(360, Math.floor(window.innerWidth * 0.32)));
}

export function clampExplorerWidth(value: number): number {
  return Math.min(Math.max(Math.round(value), EXPLORER_MIN_WIDTH), explorerMaxWidth());
}

export function subscribeToMobileViewport(onChange: () => void): () => void {
  const query = window.matchMedia("(max-width: 767px)");
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function mobileViewportSnapshot(): boolean {
  return window.matchMedia("(max-width: 767px)").matches;
}

export function serverViewportSnapshot(): boolean {
  return false;
}

export function subscribeToViewportResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

export function explorerMaxWidthSnapshot(): number {
  return explorerMaxWidth();
}

export function serverExplorerMaxWidthSnapshot(): number {
  return 360;
}

export function parseTab(value: string | undefined): WorkspaceTab {
  switch (value) {
    case "history":
    case "runs":
      return "history";
    case "design":
      return "design";
    default:
      return "run";
  }
}

export function groupKey(group: { id: number | null }): string {
  return group.id === null ? "unassigned" : String(group.id);
}

export function readDetail(raw: unknown): TaskDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.name !== "string") return null;
  const latest = row.latest_run;
  return {
    id: row.id,
    name: row.name,
    description: typeof row.description === "string" ? row.description : null,
    concurrency: typeof row.concurrency === "number" ? row.concurrency : 1,
    is_enabled: row.is_enabled !== false,
    published: row.published === true,
    folder_id: typeof row.folder_id === "number" ? row.folder_id : null,
    folder_name: typeof row.folder_name === "string" ? row.folder_name : null,
    permissions: Array.isArray(row.permissions)
      ? (row.permissions.filter((item) => typeof item === "string") as TaskPermission[])
      : [],
    schedule_enabled: row.schedule_enabled === true,
    schedule_next_run_at:
      typeof row.schedule_next_run_at === "string" ? row.schedule_next_run_at : null,
    schedule_timezone: typeof row.schedule_timezone === "string" ? row.schedule_timezone : null,
    latest_run:
      latest && typeof latest === "object" && typeof (latest as { id?: unknown }).id === "number"
        ? {
            id: (latest as { id: number }).id,
            status:
              typeof (latest as { status?: unknown }).status === "string"
                ? (latest as { status: string }).status
                : "queued",
            created_at:
              typeof (latest as { created_at?: unknown }).created_at === "string"
                ? (latest as { created_at: string }).created_at
                : null,
          }
        : null,
  };
}

export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function explain(body: unknown, status: number): string {
  if (!body || typeof body !== "object" || !("detail" in body)) {
    return `Request failed (${status})`;
  }
  const detail = (body as { detail: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const record = detail as { message?: unknown };
    if (typeof record.message === "string") return record.message;
  }
  return `Request failed (${status})`;
}
