import { describe, expect, it } from "vitest";

import { freshNode, pastedNodeData, type OperatorFlowNode } from "@/lib/dagFlow";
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
    expect(freshNode("timedelta", 2).data.displayName).toBe("Wait");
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

describe("pastedNodeData", () => {
  it("keeps the trigger rule and deep-copies every array setting", () => {
    const headers = [{ name: "Authorization", value: "Bearer token" }];
    const sheets = [{ name: "orders", sql: "select 1" }];
    const args = ["--date", "{{ var.day }}"];
    const allowedStates = ["success" as const];
    const failedStates = ["failed" as const, "cancelled" as const];
    const source = {
      id: "n2",
      type: "operator",
      position: { x: 10, y: 20 },
      data: {
        operator: "http",
        config: {
          headers,
          sheets,
          args,
          allowed_states: [...allowedStates],
          failed_states: [...failedStates],
          env: { MODE: "fast" },
          method: "POST" as const,
        },
        passOutput: true,
        displayName: "Call API",
        description: "Daily sync",
        triggerRule: "all_done" as const,
        inputs: [{ name: "unused", type: "string" as const, required: false, sensitive: false }],
      },
    } satisfies OperatorFlowNode;

    const pasted = pastedNodeData(source);
    expect(pasted.triggerRule).toBe("all_done");
    expect(pasted.config).toEqual(source.data.config);
    expect(pasted.inputs).toEqual([]);
    expect(pasted.config.headers).not.toBe(source.data.config.headers);
    expect(pasted.config.sheets?.[0]).not.toBe(source.data.config.sheets?.[0]);
    expect(pasted.config.args).not.toBe(source.data.config.args);
    expect(pasted.config.allowed_states).not.toBe(source.data.config.allowed_states);
    expect(pasted.config.failed_states).not.toBe(source.data.config.failed_states);
    expect(pasted.config.env).not.toBe(source.data.config.env);

    pasted.config.headers![0].name = "Changed";
    pasted.config.sheets![0].sql = "select 2";
    pasted.config.args!.push("--verbose");
    pasted.config.failed_states!.push("failed");
    expect(source.data.config.headers[0].name).toBe("Authorization");
    expect(source.data.config.sheets![0].sql).toBe("select 1");
    expect(source.data.config.args).toEqual(["--date", "{{ var.day }}"]);
    expect(source.data.config.failed_states).toEqual(["failed", "cancelled"]);
  });
});
