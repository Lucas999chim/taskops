import { describe, expect, it } from "vitest";
import {
  buildPlaceholderCatalog,
  mergeScopedVariables,
  variableScopeBadgeLabel,
} from "./placeholderCatalog";

describe("mergeScopedVariables", () => {
  it("applies Task > Team (lowest team_id) > Global precedence without leaking values", () => {
    const merged = mergeScopedVariables(
      [{ name: "API_URL" }, { name: "TASK_ONLY" }],
      [
        {
          key: "API_URL",
          team_id: 2,
          team_name: "Beta",
          is_secret: false,
          description: "beta override",
        },
        {
          key: "API_URL",
          team_id: null,
          team_name: null,
          is_secret: false,
          description: "global fallback",
        },
        {
          key: "TEAM_SECRET",
          team_id: 5,
          team_name: "Zeta",
          is_secret: true,
          description: "zeta secret",
        },
        {
          key: "TEAM_SECRET",
          team_id: 2,
          team_name: "Alpha",
          is_secret: true,
          description: "alpha secret",
        },
        {
          key: "GLOBAL_ENV",
          team_id: null,
          team_name: null,
          is_secret: false,
          description: "prod",
        },
      ],
    );

    expect(merged).toEqual([
      {
        name: "API_URL",
        scope: "task",
        teamId: null,
        teamName: null,
        isSecret: false,
        description: "",
      },
      {
        name: "TASK_ONLY",
        scope: "task",
        teamId: null,
        teamName: null,
        isSecret: false,
        description: "",
      },
      {
        name: "TEAM_SECRET",
        scope: "team",
        teamId: 2,
        teamName: "Alpha",
        isSecret: true,
        description: "alpha secret",
      },
      {
        name: "GLOBAL_ENV",
        scope: "global",
        teamId: null,
        teamName: null,
        isSecret: false,
        description: "prod",
      },
    ]);
    expect(variableScopeBadgeLabel(merged[0]!)).toBe("Task");
    expect(variableScopeBadgeLabel(merged[2]!)).toBe("Team: Alpha");
    expect(variableScopeBadgeLabel(merged[3]!)).toBe("Global");
  });

  it("ignores invalid variable names", () => {
    const merged = mergeScopedVariables(
      [{ name: "123invalid" }, { name: "   " }, { name: "VALID_KEY" }],
      [{ key: "bad-key", team_id: null, team_name: null, is_secret: false }],
    );
    expect(merged.map((item) => item.name)).toEqual(["VALID_KEY"]);
  });
});

describe("buildPlaceholderCatalog", () => {
  it("tags merged variable entries with scope, teamName, and isSecret", () => {
    const catalog = buildPlaceholderCatalog({
      nodeId: "n1",
      nodes: [
        { id: "start", data: { operator: "start", inputs: [{ name: "day" }] } },
        { id: "n1", data: { operator: "sql_execute" } },
      ],
      edges: [{ source: "start", target: "n1" }],
      variables: [{ name: "LOCAL_VAR" }],
      centralizedVariables: [
        { key: "LOCAL_VAR", team_id: null, team_name: null, is_secret: false },
        { key: "TEAM_TOKEN", team_id: 3, team_name: "Data", is_secret: true },
        { key: "SHARED_ENV", team_id: null, team_name: null, is_secret: false },
      ],
    });

    const vars = catalog.entries.filter((entry) => entry.kind === "variable");
    expect(vars).toEqual([
      { kind: "variable", name: "LOCAL_VAR", scope: "task", teamName: null, isSecret: false },
      { kind: "variable", name: "TEAM_TOKEN", scope: "team", teamName: "Data", isSecret: true },
      { kind: "variable", name: "SHARED_ENV", scope: "global", teamName: null, isSecret: false },
    ]);
  });
});
