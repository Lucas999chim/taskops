import { describe, expect, it } from "vitest";

import { freshNode } from "@/lib/dagFlow";
import type { OperatorParam } from "@/lib/operatorCatalog";

function param(overrides: Partial<OperatorParam>): OperatorParam {
  return {
    name: "value",
    label: "Value",
    type: "string",
    required: false,
    default: null,
    options: [],
    connectionKind: null,
    templateable: false,
    description: "",
    ...overrides,
  };
}

describe("freshNode", () => {
  it("keeps the full built-in default config and label", () => {
    expect(freshNode("timedelta", 2).data.config).toEqual({ seconds: 1 });
    expect(freshNode("timedelta", 2).data.displayName).toBe("Timedelta");
    expect(freshNode("bash", 3).data.config).toMatchObject({ command: "" });
  });

  it("initializes a plugin node from manifest defaults", () => {
    const node = freshNode("example_echo", 4, {
      label: "Example Echo",
      params: [
        param({ name: "message", default: "hello" }),
        param({ name: "count", type: "number", default: 0 }),
        param({ name: "optional" }),
      ],
    });
    expect(node.data.config).toEqual({ message: "hello", count: 0 });
    expect(node.data.displayName).toBe("Example Echo");
    expect(node.data.operator).toBe("example_echo");
  });
});
