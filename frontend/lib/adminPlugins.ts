/** Tolerant reader for `GET /admin/plugins` and `POST /admin/plugins/reload`. */

export const PLUGIN_DIRECTORY_STATUSES = ["ready", "missing", "unset"] as const;

export type PluginDirectoryStatus = (typeof PLUGIN_DIRECTORY_STATUSES)[number];

export type AdminPlugin = {
  id: string;
  label: string;
  category: string;
  description: string;
  icon: string;
  kind: "standard" | "branch" | "sensor";
  /** Path relative to the plugins root, for packages `dir/__init__.py`. */
  file: string;
  /** Absolute path of the module the registry loaded. */
  path: string;
  /** ISO timestamp of the file's last modification, or null when unavailable. */
  modifiedAt: string | null;
};

export type AdminPluginError = {
  file: string;
  error: string;
};

export type AdminPluginsSnapshot = {
  directory: string | null;
  directoryStatus: PluginDirectoryStatus;
  lastScanAt: string | null;
  loaded: AdminPlugin[];
  errors: AdminPluginError[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readDirectoryStatus(
  raw: unknown,
  directory: string | null,
): PluginDirectoryStatus {
  if (
    typeof raw === "string" &&
    (PLUGIN_DIRECTORY_STATUSES as readonly string[]).includes(raw)
  ) {
    return raw as PluginDirectoryStatus;
  }
  return directory === null ? "unset" : "ready";
}

function readPlugin(raw: unknown): AdminPlugin | null {
  if (!isRecord(raw)) return null;
  const id = readText(raw.id).trim();
  if (id === "") return null;
  const path = readText(raw.path);
  const file = readText(raw.file) || (path === "" ? "" : path.split("/").pop() ?? "");
  return {
    id,
    label: readText(raw.label).trim() || id,
    category: readText(raw.category).trim() || "Custom",
    description: readText(raw.description),
    icon: readText(raw.icon),
    kind:
      raw.kind === "branch" || raw.kind === "sensor" ? raw.kind : "standard",
    file,
    path,
    modifiedAt: readText(raw.modified_at) || null,
  };
}

function readError(raw: unknown): AdminPluginError | null {
  if (!isRecord(raw)) return null;
  const file = readText(raw.file).trim();
  const error = readText(raw.error).trim();
  if (file === "" && error === "") return null;
  return { file: file || "(unknown file)", error: error || "Unknown load error" };
}

/** Null only when the envelope is unusable; malformed rows are skipped. */
export function readAdminPlugins(body: unknown): AdminPluginsSnapshot | null {
  if (!isRecord(body)) return null;
  const directoryRaw = body.plugins_dir ?? body.directory;
  const directory =
    typeof directoryRaw === "string" && directoryRaw.trim() !== ""
      ? directoryRaw.trim()
      : null;
  const loadedRaw = Array.isArray(body.loaded)
    ? body.loaded
    : Array.isArray(body.plugins)
      ? body.plugins
      : null;
  if (loadedRaw === null) return null;
  const errorsRaw = Array.isArray(body.errors) ? body.errors : [];
  return {
    directory,
    directoryStatus: readDirectoryStatus(body.directory_status, directory),
    lastScanAt: readText(body.last_scan_at) || null,
    loaded: loadedRaw
      .map(readPlugin)
      .filter((plugin): plugin is AdminPlugin => plugin !== null),
    errors: errorsRaw
      .map(readError)
      .filter((error): error is AdminPluginError => error !== null),
  };
}

export type PluginSource = {
  id: string;
  file: string;
  path: string;
  content: string;
  bytes: number;
  modifiedAt: string | null;
};

/** Tolerant reader for `GET /admin/plugins/{id}/source`. */
export function readPluginSource(body: unknown): PluginSource | null {
  if (!isRecord(body)) return null;
  const id = readText(body.id).trim();
  if (id === "" || typeof body.content !== "string") return null;
  return {
    id,
    file: readText(body.file),
    path: readText(body.path),
    content: body.content,
    bytes:
      typeof body.bytes === "number" && Number.isFinite(body.bytes)
        ? body.bytes
        : body.content.length,
    modifiedAt: readText(body.modified_at) || null,
  };
}

export function directoryStatusLabel(status: PluginDirectoryStatus): string {
  switch (status) {
    case "ready":
      return "Ready";
    case "missing":
      return "Directory missing";
    case "unset":
      return "Not configured";
  }
}

export function directoryStatusTone(
  status: PluginDirectoryStatus,
): "green" | "orange" | "red" {
  switch (status) {
    case "ready":
      return "green";
    case "missing":
      return "red";
    case "unset":
      return "orange";
  }
}

