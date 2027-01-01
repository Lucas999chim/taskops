export type RunDetailLayoutMode = "stacked" | "split";

export const RUN_DETAIL_LAYOUT_STORAGE_KEY = "taskops.runDetail.layout";
export const RUN_DETAIL_LEFT_RATIO_STORAGE_KEY = "taskops.runDetail.leftRatio";
export const RUN_DETAIL_LAYOUT_MIN_RATIO = 0.3;
export const RUN_DETAIL_LAYOUT_MAX_RATIO = 0.7;
export const RUN_DETAIL_LAYOUT_DEFAULT_RATIO = 0.5;
export const RUN_DETAIL_LAYOUT_MIN_PANE_PX = 300;
export const RUN_DETAIL_LAYOUT_DESKTOP_QUERY = "(min-width: 1024px)";

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredLayoutMode(storage?: Storage | null): RunDetailLayoutMode {
  try {
    return resolveStorage(storage)?.getItem(RUN_DETAIL_LAYOUT_STORAGE_KEY) === "split"
      ? "split"
      : "stacked";
  } catch {
    return "stacked";
  }
}

export function writeStoredLayoutMode(
  mode: RunDetailLayoutMode,
  storage?: Storage | null,
): void {
  try {
    resolveStorage(storage)?.setItem(RUN_DETAIL_LAYOUT_STORAGE_KEY, mode);
  } catch {
    // Storage can be unavailable or quota-limited in privacy modes.
  }
}

/**
 * Keep the console between 30% and 70% of the workspace while leaving at least
 * 300px for each pane whenever the container is wide enough.
 */
export function clampLeftRatio(ratio: number, containerWidth?: number): number {
  if (!Number.isFinite(ratio)) return RUN_DETAIL_LAYOUT_DEFAULT_RATIO;
  let min = RUN_DETAIL_LAYOUT_MIN_RATIO;
  let max = RUN_DETAIL_LAYOUT_MAX_RATIO;
  if (containerWidth !== undefined && Number.isFinite(containerWidth) && containerWidth > 0) {
    min = Math.max(min, Math.min(RUN_DETAIL_LAYOUT_DEFAULT_RATIO, RUN_DETAIL_LAYOUT_MIN_PANE_PX / containerWidth));
    max = Math.min(max, Math.max(RUN_DETAIL_LAYOUT_DEFAULT_RATIO, 1 - RUN_DETAIL_LAYOUT_MIN_PANE_PX / containerWidth));
  }
  if (min > max) return RUN_DETAIL_LAYOUT_DEFAULT_RATIO;
  return Math.min(max, Math.max(min, ratio));
}

export function readStoredLeftRatio(storage?: Storage | null): number {
  try {
    const raw = resolveStorage(storage)?.getItem(RUN_DETAIL_LEFT_RATIO_STORAGE_KEY);
    if (raw === null || raw === undefined || raw.trim() === "") {
      return RUN_DETAIL_LAYOUT_DEFAULT_RATIO;
    }
    return clampLeftRatio(Number.parseFloat(raw));
  } catch {
    return RUN_DETAIL_LAYOUT_DEFAULT_RATIO;
  }
}

export function writeStoredLeftRatio(ratio: number, storage?: Storage | null): void {
  try {
    resolveStorage(storage)?.setItem(
      RUN_DETAIL_LEFT_RATIO_STORAGE_KEY,
      String(clampLeftRatio(ratio)),
    );
  } catch {
    // Storage can be unavailable or quota-limited in privacy modes.
  }
}
