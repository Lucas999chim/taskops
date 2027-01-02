import { LIST_PAGE_SIZE } from "@/components/connections/connectionTypes";
import { clampPage, pageSlice } from "@/lib/pagination";

export const SECRET_MASK = "••••••••";
export const VARIABLE_KEY_MAX = 128;
export const VARIABLE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type VariableRow = {
  id: number;
  key: string;
  value: string | null;
  is_secret: boolean;
  has_value: boolean;
  value_masked: string | null;
  description: string;
  team_id: number | null;
  team_name: string | null;
};

export type VariableDraft = {
  key: string;
  value: string;
  isSecret: boolean;
  description: string;
  teamId: number | null;
};

export type VariableTeamOption = {
  id: number;
  name: string;
  is_team_admin?: boolean;
};

export function emptyVariableDraft(teamId: number | null = null): VariableDraft {
  return { key: "", value: "", isSecret: false, description: "", teamId };
}

export function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readVariable(item: unknown): VariableRow | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  if (
    typeof row.id !== "number" ||
    typeof row.key !== "string" ||
    typeof row.is_secret !== "boolean"
  ) {
    return null;
  }
  const isSecret = row.is_secret;
  return {
    id: row.id,
    key: row.key,
    value: typeof row.value === "string" ? row.value : null,
    is_secret: isSecret,
    has_value: row.has_value === true,
    value_masked:
      typeof row.value_masked === "string"
        ? row.value_masked
        : isSecret
          ? SECRET_MASK
          : null,
    description: typeof row.description === "string" ? row.description : "",
    team_id: optionalNumber(row.team_id),
    team_name: optionalString(row.team_name),
  };
}

export function parseVariables(body: unknown): VariableRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: VariableRow[] = [];
  for (const item of body) {
    const row = readVariable(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

export function parseVariableTeams(body: unknown): VariableTeamOption[] | null {
  if (!Array.isArray(body)) return null;
  const teams: VariableTeamOption[] = [];
  for (const item of body) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "number" || typeof row.name !== "string") return null;
    teams.push({
      id: row.id,
      name: row.name,
      is_team_admin: row.is_team_admin === true,
    });
  }
  return teams;
}

export function variableKeyError(key: string): string | null {
  if (key.trim() === "") return "Key is required.";
  if (key.length > VARIABLE_KEY_MAX) return `Key must be at most ${VARIABLE_KEY_MAX} characters.`;
  if (!VARIABLE_KEY_PATTERN.test(key)) {
    return "Use letters, digits, and underscores only; start with a letter or underscore.";
  }
  return null;
}

export function variableScopeLabel(row: { team_id: number | null; team_name: string | null }) {
  if (row.team_id === null) return "Global";
  return row.team_name?.trim() || `Team #${row.team_id}`;
}

export function variableDisplayValue(row: VariableRow): string {
  if (row.is_secret) return row.value_masked || SECRET_MASK;
  if (row.value === null) return row.has_value ? SECRET_MASK : "";
  return row.value;
}

export function matchVariable(row: VariableRow, needle: string): boolean {
  const query = needle.trim().toLowerCase();
  if (query === "") return true;
  return (
    row.key.toLowerCase().includes(query) ||
    row.description.toLowerCase().includes(query) ||
    variableScopeLabel(row).toLowerCase().includes(query)
  );
}

export type VariableScopeFilter = "all" | "global" | `team:${number}`;

export function scopeFilterValue(value: string): VariableScopeFilter {
  if (value === "global") return "global";
  if (value.startsWith("team:")) {
    const id = Number(value.slice("team:".length));
    if (Number.isInteger(id) && id > 0) return `team:${id}`;
  }
  return "all";
}

export function matchVariableScope(row: VariableRow, filter: VariableScopeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "global") return row.team_id === null;
  return row.team_id === Number(filter.slice("team:".length));
}

export function scopedVariables(
  rows: VariableRow[],
  query: string,
  scope: VariableScopeFilter,
) {
  return rows.filter((row) => matchVariableScope(row, scope) && matchVariable(row, query));
}

export type VariableKindFilter = "plain" | "secret";

export function variableScopeValue(row: Pick<VariableRow, "team_id">): string {
  return row.team_id === null ? "global" : `team:${row.team_id}`;
}

export function variableKindValue(row: Pick<VariableRow, "is_secret">): VariableKindFilter {
  return row.is_secret ? "secret" : "plain";
}

/** Multi-select faceted filtering for the Variables list. */
export function facetedVariables(
  rows: VariableRow[],
  query: string,
  scopes: string[],
  kinds: string[],
): VariableRow[] {
  return rows.filter((row) => {
    if (!matchVariable(row, query)) return false;
    if (scopes.length > 0 && !scopes.includes(variableScopeValue(row))) return false;
    if (kinds.length > 0 && !kinds.includes(variableKindValue(row))) return false;
    return true;
  });
}

export function variablePage<T>(rows: T[], page: number) {
  const safePage = clampPage(page, rows.length, LIST_PAGE_SIZE);
  return { page: safePage, visible: pageSlice(rows, safePage, LIST_PAGE_SIZE) };
}

export function variablePatchBody(
  row: VariableRow,
  draft: VariableDraft,
  teamId: number | null,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    description: draft.description,
    is_secret: draft.isSecret,
    team_id: teamId,
  };
  // A secret edit with a blank value keeps the stored ciphertext intact.
  if (!row.is_secret || draft.value !== "") {
    body.value = draft.value;
  }
  return body;
}

export function variableCreateBody(
  draft: VariableDraft,
  teamId: number | null,
): Record<string, unknown> {
  return {
    key: draft.key,
    value: draft.value,
    is_secret: draft.isSecret,
    description: draft.description,
    team_id: teamId,
  };
}

export function variableError(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0] as { msg?: unknown };
      if (typeof first?.msg === "string") return first.msg;
    }
  }
  return `Request failed (${status})`;
}

export type VariableReferenceTask = {
  id: number;
  name: string;
};

export type VariableReferences = {
  variable_id: number;
  key: string;
  tasks: VariableReferenceTask[];
  hidden_count: number;
};

export function parseVariableReferences(body: unknown): VariableReferences | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (
    typeof row.variable_id !== "number" ||
    typeof row.key !== "string" ||
    !Array.isArray(row.tasks) ||
    typeof row.hidden_count !== "number" ||
    !Number.isInteger(row.hidden_count) ||
    row.hidden_count < 0
  ) {
    return null;
  }
  const tasks: VariableReferenceTask[] = [];
  for (const item of row.tasks) {
    if (!item || typeof item !== "object") return null;
    const task = item as Record<string, unknown>;
    if (typeof task.id !== "number" || typeof task.name !== "string") return null;
    tasks.push({ id: task.id, name: task.name });
  }
  return {
    variable_id: row.variable_id,
    key: row.key,
    tasks,
    hidden_count: row.hidden_count,
  };
}
