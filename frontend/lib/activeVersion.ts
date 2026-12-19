export type VersionOption = {
  id: number;
  version: number;
  archived?: boolean;
  is_active?: boolean;
};

export function parseVersionOption(value: unknown): VersionOption | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "number" || typeof row.version !== "number") return null;
  return {
    ...(value as VersionOption),
    archived: row.archived === true,
    is_active: row.is_active === true,
  };
}

export function parseVersionOptions(body: unknown): VersionOption[] {
  if (!Array.isArray(body)) return [];
  const rows: VersionOption[] = [];
  for (const item of body) {
    const row = parseVersionOption(item);
    if (row) rows.push(row);
  }
  return rows;
}

export function activeVersionOption<T extends VersionOption>(rows: T[]): T | null {
  return rows.find((row) => row.is_active === true && row.archived !== true) ?? null;
}

export function defaultRunVersion<T extends VersionOption>(rows: T[]): T | null {
  const active = activeVersionOption(rows);
  if (active) return active;
  return rows.reduce<T | null>((best, row) => {
    if (row.archived) return best;
    if (!best || row.version > best.version) return row;
    return best;
  }, null);
}

export function nextVersionNumber(rows: VersionOption[]): number {
  return rows.reduce((max, row) => Math.max(max, row.version), 0) + 1;
}

/** Read the backend's next version number, which counts unpublished snapshots too. */
export function parseNextVersion(body: unknown): number | null {
  if (!body || typeof body !== "object") return null;
  const value = (body as Record<string, unknown>).next_version;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

/** Prefer the backend value and keep the published-rows calculation as a fallback. */
export function nextPublishVersion(
  serverNextVersion: number | null,
  rows: VersionOption[],
): number {
  return serverNextVersion ?? nextVersionNumber(rows);
}

export function versionOptionLabel(row: VersionOption): string {
  if (row.archived) return `v${row.version} · Archived`;
  if (row.is_active) return `v${row.version} (Active)`;
  return `v${row.version}`;
}

export function canArchiveVersion(row: VersionOption | null): boolean {
  return row !== null && row.archived !== true && row.is_active !== true;
}
