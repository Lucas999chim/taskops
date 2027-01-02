import { describe, expect, it } from "vitest";

import {
  emptyVariableDraft,
  facetedVariables,
  matchVariable,
  matchVariableScope,
  parseVariableReferences,
  parseVariableTeams,
  parseVariables,
  scopeFilterValue,
  scopedVariables,
  SECRET_MASK,
  variableCreateBody,
  variableDisplayValue,
  variableKindValue,
  variableScopeValue,
  variableKeyError,
  variablePatchBody,
  variableScopeLabel,
  type VariableRow,
} from "@/lib/variables";
import {
  canManageAllVariables,
  canReadVariables,
  canWriteVariable,
  type SessionUser,
} from "@/lib/session";

const plain: VariableRow = {
  id: 1,
  key: "REPORT_ROOT",
  value: "/data/reports",
  is_secret: false,
  has_value: true,
  value_masked: null,
  description: "Shared report root",
  team_id: null,
  team_name: null,
};

const secret: VariableRow = {
  id: 2,
  key: "DB_PASSWORD",
  value: null,
  is_secret: true,
  has_value: true,
  value_masked: SECRET_MASK,
  description: "Warehouse password",
  team_id: 7,
  team_name: "Analytics",
};

function user(overrides: Partial<SessionUser> = {}): SessionUser {
  return {
    username: "user",
    role: "user",
    auth_source: "local_user",
    ...overrides,
  };
}

describe("variable parsing", () => {
  it("parses the list payload and keeps secret rows masked", () => {
    const rows = parseVariables([plain, secret]);
    expect(rows).toEqual([plain, secret]);
    expect(rows).not.toBeNull();
    expect(rows![1].value).toBeNull();
    expect(rows![1].value_masked).toBe("••••••••");
  });

  it("rejects malformed rows", () => {
    expect(parseVariables({})).toBeNull();
    expect(parseVariables([{ id: 1 }])).toBeNull();
    expect(parseVariables([{ id: 1, key: "A", is_secret: "yes" }])).toBeNull();
  });

  it("parses team options and keeps team admin flags", () => {
    expect(
      parseVariableTeams([
        { id: 3, name: "Ops", is_team_admin: true },
        { id: 4, name: "Data" },
      ]),
    ).toEqual([
      { id: 3, name: "Ops", is_team_admin: true },
      { id: 4, name: "Data", is_team_admin: false },
    ]);
    expect(parseVariableTeams([{ id: "3", name: "Ops" }])).toBeNull();
  });

  it("parses variable reference summaries and rejects invalid shapes", () => {
    expect(
      parseVariableReferences({
        variable_id: 9,
        key: "SHARED_REF",
        tasks: [{ id: 1, name: "Daily ETL" }],
        hidden_count: 2,
      }),
    ).toEqual({
      variable_id: 9,
      key: "SHARED_REF",
      tasks: [{ id: 1, name: "Daily ETL" }],
      hidden_count: 2,
    });
    expect(parseVariableReferences(null)).toBeNull();
    expect(
      parseVariableReferences({
        variable_id: 9,
        key: "SHARED_REF",
        tasks: [{ id: "1", name: "Bad" }],
        hidden_count: 0,
      }),
    ).toBeNull();
    expect(
      parseVariableReferences({
        variable_id: 9,
        key: "SHARED_REF",
        tasks: [],
        hidden_count: -1,
      }),
    ).toBeNull();
  });
});

describe("variable display helpers", () => {
  it("masks secret values and never exposes plaintext", () => {
    expect(variableDisplayValue(secret)).toBe("••••••••");
    expect(variableDisplayValue(plain)).toBe("/data/reports");
    expect(
      variableDisplayValue({ ...secret, value: "leaked", value_masked: null }),
    ).toBe("••••••••");
  });

  it("labels Global and team scopes", () => {
    expect(variableScopeLabel(plain)).toBe("Global");
    expect(variableScopeLabel(secret)).toBe("Analytics");
    expect(variableScopeLabel({ team_id: 9, team_name: null })).toBe("Team #9");
  });

  it("validates key syntax and length", () => {
    expect(variableKeyError("REPORT_ROOT")).toBeNull();
    expect(variableKeyError("_private_2")).toBeNull();
    expect(variableKeyError("")).toContain("required");
    expect(variableKeyError("1BAD")).toContain("letters, digits");
    expect(variableKeyError("bad-key")).toContain("letters, digits");
    expect(variableKeyError("x".repeat(129))).toContain("128");
  });

  it("filters by search text and team scope", () => {
    expect(matchVariable(plain, "report")).toBe(true);
    expect(matchVariable(plain, "warehouse")).toBe(false);
    expect(matchVariable(secret, "analytics")).toBe(true);
    expect(matchVariable(secret, "password")).toBe(true);

    expect(scopeFilterValue("global")).toBe("global");
    expect(scopeFilterValue("team:7")).toBe("team:7");
    expect(scopeFilterValue("team:nope")).toBe("all");
    expect(scopeFilterValue("")).toBe("all");

    expect(matchVariableScope(plain, "all")).toBe(true);
    expect(matchVariableScope(plain, "global")).toBe(true);
    expect(matchVariableScope(secret, "global")).toBe(false);
    expect(matchVariableScope(secret, "team:7")).toBe(true);
    expect(matchVariableScope(secret, "team:8")).toBe(false);
    expect(scopedVariables([plain, secret], "password", "all")).toEqual([secret]);
    expect(scopedVariables([plain, secret], "", "team:7")).toEqual([secret]);
  });

  it("builds create and patch bodies, keeping a blank secret value unchanged", () => {
    const create = emptyVariableDraft(3);
    expect(
      variableCreateBody({ ...create, key: "API_HOST", value: "api.test" }, 3),
    ).toEqual({
      key: "API_HOST",
      value: "api.test",
      is_secret: false,
      description: "",
      team_id: 3,
    });

    expect(
      variablePatchBody(
        secret,
        {
          key: "DB_PASSWORD",
          value: "",
          isSecret: true,
          description: "Updated",
          teamId: 7,
        },
        7,
      ),
    ).toEqual({
      description: "Updated",
      is_secret: true,
      team_id: 7,
    });
    expect(
      variablePatchBody(
        secret,
        {
          key: "DB_PASSWORD",
          value: "new-secret",
          isSecret: true,
          description: "Updated",
          teamId: 8,
        },
        8,
      ),
    ).toEqual({
      description: "Updated",
      is_secret: true,
      team_id: 8,
      value: "new-secret",
    });
    expect(
      variablePatchBody(
        plain,
        {
          key: "REPORT_ROOT",
          value: "/new",
          isSecret: false,
          description: "",
          teamId: null,
        },
        null,
      ),
    ).toEqual({
      description: "",
      is_secret: false,
      team_id: null,
      value: "/new",
    });
  });
});

describe("variable permission helpers", () => {
  it("lets global admins and developers manage every scope", () => {
    expect(canManageAllVariables(user({ role: "admin" }))).toBe(true);
    expect(canManageAllVariables(user({ is_global_admin: true }))).toBe(true);
    expect(canManageAllVariables(user({ role: "developer" }))).toBe(true);
    expect(canManageAllVariables(user())).toBe(false);
    expect(canWriteVariable(user({ role: "admin" }), plain)).toBe(true);
    expect(canWriteVariable(user({ role: "admin" }), secret)).toBe(true);
  });

  it("lets team admins manage only their own team variables", () => {
    const teamAdmin = user({ team_admin_of: [7] });
    expect(canReadVariables(teamAdmin)).toBe(true);
    expect(canWriteVariable(teamAdmin, secret)).toBe(true);
    expect(canWriteVariable(teamAdmin, plain)).toBe(false);
    expect(canWriteVariable(teamAdmin, { team_id: 8 })).toBe(false);
    expect(canManageAllVariables(teamAdmin)).toBe(false);
  });

  it("lets task editors read but not write and hides variables from plain viewers", () => {
    const editor = user({ can_read_variables: true, can_read_connections: true });
    expect(canReadVariables(editor)).toBe(true);
    expect(canWriteVariable(editor, secret)).toBe(false);
    expect(canWriteVariable(editor, plain)).toBe(false);

    const viewer = user({ can_read_variables: false, can_read_connections: false });
    expect(canReadVariables(viewer)).toBe(false);
    expect(canReadVariables(null)).toBe(false);
  });
});

describe("faceted variable filters", () => {
  it("classifies scope and kind and combines fields with AND", () => {
    expect(variableScopeValue(plain)).toBe("global");
    expect(variableScopeValue(secret)).toBe("team:7");
    expect(variableKindValue(plain)).toBe("plain");
    expect(variableKindValue(secret)).toBe("secret");
    expect(facetedVariables([plain, secret], "", [], [])).toEqual([plain, secret]);
    expect(facetedVariables([plain, secret], "", ["team:7"], ["secret"])).toEqual([secret]);
    expect(facetedVariables([plain, secret], "", ["global"], ["secret"])).toEqual([]);
    expect(facetedVariables([plain, secret], "warehouse", ["team:7"], [])).toEqual([secret]);
  });
});
