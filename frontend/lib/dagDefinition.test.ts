import { describe, expect, it } from "vitest";

import {
  defaultConfig,
  definitionError,
  operatorLabel,
  parseDefinition,
  serializeDefinition,
} from "@/lib/dagDefinition";

function definition(operator: string, config: Record<string, unknown>) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 0, y: 0 },
      },
      {
        id: "n2",
        display_name: "Custom",
        operator,
        config,
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 200, y: 0 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

describe("custom and removed operators", () => {
  it("keeps a custom plugin node and its config when parsing", () => {
    const parsed = parseDefinition(
      definition("example_echo", { message: "hi", count: 0, verbose: false, source: "7" }),
    );
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.operator).toBe("example_echo");
    expect(node?.config).toEqual({ message: "hi", count: 0, verbose: false, source: "7" });
  });

  it("keeps a removed plugin node so the canvas can show it as unavailable", () => {
    const parsed = parseDefinition(definition("removed_plugin", { legacy: { a: 1 } }));
    const node = parsed.nodes.find((item) => item.id === "n2");
    expect(node?.operator).toBe("removed_plugin");
    expect(node?.config).toEqual({ legacy: { a: 1 } });
  });

  it("round-trips an unknown operator without applying built-in defaults", () => {
    const parsed = parseDefinition(definition("removed_plugin", { old_value: "keep me" }));
    const saved = serializeDefinition(parsed);
    const node = saved.nodes.find((item) => item.id === "n2");
    expect(node?.operator).toBe("removed_plugin");
    expect(node?.config).toEqual({ old_value: "keep me" });
  });

  it("does not block publishing a graph whose plugin is missing", () => {
    const parsed = parseDefinition(definition("removed_plugin", { old_value: "keep me" }));
    expect(definitionError(parsed)).toBeNull();
  });

  it("labels an unknown operator with its raw id and has no built-in defaults", () => {
    expect(operatorLabel("removed_plugin")).toBe("removed_plugin");
    expect(defaultConfig("removed_plugin")).toEqual({});
  });

  it("drops an operator id that cannot be a plugin id", () => {
    const parsed = parseDefinition(definition("not a valid id!", {}));
    expect(parsed.nodes.some((item) => item.id === "n2")).toBe(false);
  });
});
