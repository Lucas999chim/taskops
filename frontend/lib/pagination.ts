export const PAGE_LIMIT = 50;

export type PageMeta = {
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

export function pagePath(path: string, page: number, limit = PAGE_LIMIT): string {
  const offset = Math.max(0, page - 1) * limit;
  const join = path.includes("?") ? "&" : "?";
  return `${path}${join}limit=${limit}&offset=${offset}`;
}

export function parsePage<T>(
  body: unknown,
  readItem: (item: unknown) => T | null,
): { items: T[]; meta: PageMeta } | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (
    !Array.isArray(record.items) ||
    typeof record.total !== "number" ||
    typeof record.limit !== "number" ||
    typeof record.offset !== "number" ||
    typeof record.has_more !== "boolean"
  ) {
    return null;
  }
  const items: T[] = [];
  for (const item of record.items) {
    const row = readItem(item);
    if (!row) return null;
    items.push(row);
  }
  return {
    items,
    meta: {
      total: record.total,
      limit: record.limit,
      offset: record.offset,
      hasMore: record.has_more,
    },
  };
}

export function lastPage(total: number, limit: number): number {
  if (limit < 1) return 1;
  return Math.max(1, Math.ceil(total / limit));
}

/** The slice of a client-side list that belongs on one page. */
export function pageSlice<T>(items: T[], page: number, limit: number): T[] {
  if (limit < 1) return items;
  const start = (Math.max(1, page) - 1) * limit;
  return items.slice(start, start + limit);
}

/** Keep a page number inside the range the current result set allows. */
export function clampPage(page: number, total: number, limit: number): number {
  return Math.min(Math.max(1, page), lastPage(total, limit));
}
