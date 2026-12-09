/** Parsing and filtering helpers for Admin → API Docs. */

export type ApiDocsOperation = {
  method: string;
  path: string;
  summary: string;
  group: string;
  isDefault: boolean;
  internalAdmin: boolean;
  selected: boolean;
};

export type ApiDocsGroup = {
  label: string;
  operations: ApiDocsOperation[];
};

export type ApiDocsSetting = {
  groups: ApiDocsGroup[];
  selectedKeys: string[];
  selectedCount: number;
  defaultCount: number;
  customised: boolean;
};

export function operationKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

function readOperation(value: unknown): ApiDocsOperation | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.method !== "string" ||
    typeof record.path !== "string" ||
    typeof record.summary !== "string" ||
    typeof record.group !== "string" ||
    typeof record.is_default !== "boolean" ||
    typeof record.internal_admin !== "boolean" ||
    typeof record.selected !== "boolean"
  ) {
    return null;
  }
  return {
    method: record.method.toUpperCase(),
    path: record.path,
    summary: record.summary,
    group: record.group,
    isDefault: record.is_default,
    internalAdmin: record.internal_admin,
    selected: record.selected,
  };
}

function readGroup(value: unknown): ApiDocsGroup | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.label !== "string" || !Array.isArray(record.operations)) {
    return null;
  }
  return {
    label: record.label,
    operations: record.operations.flatMap((item) => {
      const operation = readOperation(item);
      return operation ? [operation] : [];
    }),
  };
}

function readSelectedKeys(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const keys: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    if (typeof record.method !== "string" || typeof record.path !== "string") {
      return null;
    }
    keys.push(operationKey(record.method, record.path));
  }
  return keys;
}

export function readApiDocsSetting(body: unknown): ApiDocsSetting | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  if (
    !Array.isArray(record.groups) ||
    typeof record.selected_count !== "number" ||
    typeof record.default_count !== "number" ||
    typeof record.customised !== "boolean"
  ) {
    return null;
  }
  const selectedKeys = readSelectedKeys(record.selected);
  if (selectedKeys === null) return null;
  const groups = record.groups.flatMap((item) => {
    const group = readGroup(item);
    return group ? [group] : [];
  });
  return {
    groups,
    selectedKeys,
    selectedCount: record.selected_count,
    defaultCount: record.default_count,
    customised: record.customised,
  };
}

/** Filter by method, path, summary or group name; empty groups disappear. */
export function filterApiDocsGroups(
  groups: ApiDocsGroup[],
  query: string,
): ApiDocsGroup[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return groups;
  return groups
    .map((group) => ({
      ...group,
      operations: group.operations.filter(
        (operation) =>
          group.label.toLowerCase().includes(needle) ||
          operation.method.toLowerCase().includes(needle) ||
          operation.path.toLowerCase().includes(needle) ||
          operation.summary.toLowerCase().includes(needle),
      ),
    }))
    .filter((group) => group.operations.length > 0);
}

export function countSelected(groups: ApiDocsGroup[]): number {
  return groups.reduce(
    (total, group) =>
      total + group.operations.filter((operation) => operation.selected).length,
    0,
  );
}
