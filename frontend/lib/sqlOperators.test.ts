import { describe, expect, it } from "vitest";
import type { Edge } from "@xyflow/react";

import {
  defaultConfig,
  definitionError,
  operatorLabel,
  parseDefinition,
  serializeDefinition,
  type DagDefinition,
} from "@/lib/dagDefinition";
import { canConnect, freshNode } from "@/lib/dagFlow";
import { supportsPassOutput } from "@/lib/operatorHelp";

function node(operator: string, config: Record<string, unknown>, id = "n1", index = 1) {
  const fresh = freshNode(operator, index);
  return {
    ...fresh,
    id,
    data: { ...fresh.data, config: { ...fresh.data.config, ...config } },
  };
}

function definition(operator: string, config: Record<string, unknown>): DagDefinition {
  return {
    nodes: [
      {
        id: "n1",
        display_name: "n1",
        operator,
        config,
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 0, y: 0 },
      },
      {
        id: "yes",
        display_name: "yes",
        operator: "empty",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 200, y: 0 },
      },
      {
        id: "no",
        display_name: "no",
        operator: "empty",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 200, y: 120 },
      },
    ],
    edges: [],
    variables: [],
  };
}

describe("Phase A SQL operators", () => {
  it("gives the new operators stable labels and defaults", () => {
    expect(operatorLabel("sql_check")).toBe("SQL check");
    expect(operatorLabel("sql_branch")).toBe("SQL branch");
    expect(operatorLabel("empty")).toBe("Empty");
    expect(defaultConfig("empty")).toEqual({});
    expect(defaultConfig("sql_execute")).toMatchObject({
      fetch_mode: "none",
      allow_multi_statement: false,
      autocommit: false,
    });
    expect(defaultConfig("sql_check")).toMatchObject({
      data_source: "",
      sql: "",
      check_mode: "truthy",
    });
    expect(defaultConfig("sql_branch")).toMatchObject({
      data_source: "",
      sql: "",
      mode: "boolean",
    });
  });

  it("requires a data source and SQL for both result operators", () => {
    expect(definitionError(definition("sql_check", { data_source: "", sql: "SELECT 1" }))).toContain(
      "sql_check requires data_source",
    );
    expect(definitionError(definition("sql_check", { data_source: "warehouse", sql: "" }))).toContain(
      "sql_check requires sql",
    );
    expect(
      definitionError(definition("sql_branch", { data_source: "warehouse", sql: "SELECT 1" })),
    ).toContain("requires outgoing edges labeled true and false");
  });

  it("accepts node_id mode without true/false edge labels", () => {
    const parsed = definition("sql_branch", {
      data_source: "warehouse",
      sql: "SELECT 'yes'",
      mode: "node_id",
    });
    expect(definitionError(parsed)).toBeNull();
  });

  it("round-trips only the non-default advanced SQL execute options", () => {
    const parsed = parseDefinition({
      nodes: [
        {
          id: "load",
          display_name: "load",
          operator: "sql_execute",
          config: {
            data_source: "warehouse",
            sql: "SELECT 1",
            fetch_mode: "first_row",
            allow_multi_statement: true,
            autocommit: true,
          },
          pass_output_to_downstream: true,
          inputs: [],
          position: { x: 0, y: 0 },
        },
        {
          id: "plain",
          display_name: "plain",
          operator: "sql_execute",
          config: { data_source: "warehouse", sql: "SELECT 2" },
          pass_output_to_downstream: false,
          inputs: [],
          position: { x: 200, y: 0 },
        },
      ],
      edges: [],
      variables: [],
    });
    expect(parsed.nodes[0].config).toMatchObject({
      fetch_mode: "first_row",
      allow_multi_statement: true,
      autocommit: true,
    });
    const saved = serializeDefinition(parsed);
    expect(saved.nodes[0].config).toMatchObject({
      fetch_mode: "first_row",
      allow_multi_statement: true,
      autocommit: true,
    });
    expect(saved.nodes[0].config.fetch_mode).toBe("first_row");
    expect(saved.nodes[1].config).toEqual({ data_source: "warehouse", sql: "SELECT 2" });
  });

  it("rejects multi-statement with autocommit and hides sql_branch XCom", () => {
    expect(
      definitionError(
        definition("sql_execute", {
          data_source: "warehouse",
          sql: "SELECT 1; SELECT 2",
          allow_multi_statement: true,
          autocommit: true,
        }),
      ),
    ).toContain("allow_multi_statement and autocommit cannot both be enabled");
    expect(supportsPassOutput("sql_execute")).toBe(true);
    expect(supportsPassOutput("sql_check")).toBe(true);
    expect(supportsPassOutput("sql_branch")).toBe(false);
  });

  it("rejects three distinct labeled edges but accepts a duplicated canvas edge", () => {
    const three = definition("sql_branch", {
      data_source: "warehouse",
      sql: "SELECT true",
    });
    three.nodes.push({
      id: "third",
      display_name: "third",
      operator: "empty",
      config: {},
      pass_output_to_downstream: false,
      inputs: [],
      position: { x: 200, y: 240 },
    });
    three.edges = [
      { source: "n1", target: "yes", label: "true" },
      { source: "n1", target: "no", label: "false" },
      { source: "n1", target: "third", label: "true" },
    ];
    expect(definitionError(three)).toContain(
      "sql_branch requires outgoing edges labeled true and false",
    );

    const parsed = parseDefinition({
      nodes: three.nodes.map((item) => ({
        id: item.id,
        display_name: item.display_name,
        operator: item.operator,
        config: item.config,
        pass_output_to_downstream: false,
        inputs: [],
        position: item.position,
      })),
      edges: [
        { source: "n1", target: "yes", label: "true" },
        { source: "n1", target: "no", label: "false" },
        { source: "n1", target: "yes", label: "true" },
      ],
      variables: [],
    });
    expect(parsed.edges).toHaveLength(2);
    expect(definitionError(parsed)).toBeNull();
  });

  it("round-trips SQL check and node-id SQL branch config", () => {
    const parsed = parseDefinition({
      nodes: [
        {
          id: "check",
          display_name: "check",
          operator: "sql_check",
          config: { data_source: "warehouse", sql: "SELECT 1", check_mode: "row_exists" },
          position: { x: 0, y: 0 },
        },
        {
          id: "route",
          display_name: "route",
          operator: "sql_branch",
          config: { data_source: "warehouse", sql: "SELECT 'yes'", mode: "node_id" },
          position: { x: 200, y: 0 },
        },
      ],
      edges: [],
      variables: [],
    });
    const saved = serializeDefinition(parsed);
    expect(saved.nodes[0].config).toMatchObject({ check_mode: "row_exists" });
    expect(saved.nodes[1].config).toMatchObject({ mode: "node_id" });
  });
});

describe("SQL branch canvas handles", () => {
  const target = node("empty", {}, "n2", 2);
  const plain: Edge[] = [];

  it("requires a true/false handle in boolean mode", () => {
    const source = node("sql_branch", { data_source: "warehouse", sql: "SELECT true" }, "n1", 1);
    expect(canConnect([source, target], plain, "n1", "n2", "true")).toBe(true);
    expect(canConnect([source, target], plain, "n1", "n2", null)).toBe(false);
    const first: Edge = { id: "n1->n2", source: "n1", target: "n2", label: "true" };
    expect(canConnect([source, target], [first], "n1", "n2", "true")).toBe(false);
  });

  it("uses the plain source handle in node_id mode", () => {
    const source = node(
      "sql_branch",
      { data_source: "warehouse", sql: "SELECT 'n2'", mode: "node_id" },
      "n1",
      1,
    );
    expect(canConnect([source, target], plain, "n1", "n2", null)).toBe(true);
  });
});
