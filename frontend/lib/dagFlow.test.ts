import { describe, expect, it } from "vitest";
import type { Edge } from "@xyflow/react";

import {
  branchValueOptions,
  canConnect,
  freshNode,
  isLabeledBranchNode,
  nextSelectedIdFromChanges,
  pastedNodeData,
  upstreamAncestorIds,
  type OperatorFlowNode,
} from "@/lib/dagFlow";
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

    const pastedHeaders = pasted.config.headers as { name: string; value: string }[];
    const sourceHeaders = source.data.config.headers as { name: string; value: string }[];
    pastedHeaders[0].name = "Changed";
    pasted.config.sheets![0].sql = "select 2";
    pasted.config.args!.push("--verbose");
    pasted.config.failed_states!.push("failed");
    expect(sourceHeaders[0].name).toBe("Authorization");
    expect(source.data.config.sheets![0].sql).toBe("select 1");
    expect(source.data.config.args).toEqual(["--date", "{{ var.day }}"]);
    expect(source.data.config.failed_states).toEqual(["failed", "cancelled"]);
  });
});

function flowNode(id: string, operator: string): OperatorFlowNode {
  const index = Number(id.replace(/^n/, "")) || 1;
  const created = freshNode(operator, index);
  return { ...created, id };
}

function edge(source: string, target: string, label?: "true" | "false"): Edge {
  return {
    id: `${source}->${target}`,
    source,
    target,
    ...(label ? { label, sourceHandle: label } : {}),
  };
}

describe("isLabeledBranchNode", () => {
  it("covers branch and boolean sql_branch but not node_id sql_branch", () => {
    expect(isLabeledBranchNode(flowNode("n1", "branch"))).toBe(true);
    expect(isLabeledBranchNode(flowNode("n2", "sql_branch"))).toBe(true);
    const nodeIdMode = flowNode("n3", "sql_branch");
    nodeIdMode.data.config = { ...nodeIdMode.data.config, mode: "node_id" };
    expect(isLabeledBranchNode(nodeIdMode)).toBe(false);
    expect(isLabeledBranchNode(flowNode("n4", "bash"))).toBe(false);
    expect(isLabeledBranchNode(null)).toBe(false);
  });
});

describe("canConnect labeled branches", () => {
  it("requires a true or false handle on boolean sql_branch and keeps one edge per handle", () => {
    const nodes = [
      flowNode("n1", "sql_branch"),
      flowNode("n2", "bash"),
      flowNode("n3", "bash"),
      flowNode("n4", "bash"),
    ];
    expect(canConnect(nodes, [], "n1", "n2", "true")).toBe(true);
    expect(canConnect(nodes, [], "n1", "n2", "false")).toBe(true);
    expect(canConnect(nodes, [], "n1", "n2", null)).toBe(false);
    const existing = [edge("n1", "n2", "true")];
    expect(canConnect(nodes, existing, "n1", "n3", "true")).toBe(false);
    expect(canConnect(nodes, existing, "n1", "n3", "false")).toBe(true);
  });

  it("allows an unlabeled edge from node_id sql_branch", () => {
    const nodes = [flowNode("n1", "sql_branch"), flowNode("n2", "bash")];
    nodes[0].data.config = { ...nodes[0].data.config, mode: "node_id" };
    expect(canConnect(nodes, [], "n1", "n2", null)).toBe(true);
  });
});

describe("branch upstream ordering", () => {
  const nodes = [
    flowNode("n1", "start"),
    flowNode("n2", "bash"),
    flowNode("n3", "branch"),
    flowNode("n4", "bash"),
    flowNode("n5", "bash"),
  ];
  const edges = [edge("n1", "n2"), edge("n2", "n3"), edge("n3", "n5")];

  it("finds every upstream ancestor and excludes self and downstream nodes", () => {
    expect([...upstreamAncestorIds("n3", edges)].sort()).toEqual(["n1", "n2"]);
    expect([...upstreamAncestorIds("n1", edges)]).toEqual([]);
    const cyclic = [edge("n1", "n2"), edge("n2", "n1"), edge("n2", "n3")];
    expect([...upstreamAncestorIds("n3", cyclic)].sort()).toEqual(["n1", "n2"]);
    expect(upstreamAncestorIds("n3", cyclic).has("n3")).toBe(false);
  });

  it("lists upstream nodes first and marks the rest as not connected upstream", () => {
    const options = branchValueOptions(nodes[2], nodes, edges);
    expect(options.map((option) => [option.value, option.upstream])).toEqual([
      ["n1", true],
      ["n2", true],
      ["n4", false],
      ["n5", false],
    ]);
    expect(options[0].label).toBe("Start (Start)");
    expect(options[1].label).toBe("Bash (Bash)");
    expect(options[3].label).toBe("Bash (Bash) (not connected upstream)");
  });

  it("keeps a saved value that is not upstream or no longer in the list", () => {
    const branch = flowNode("n3", "branch");
    branch.data.config = { ...branch.data.config, left_node: "n4" };
    const options = branchValueOptions(branch, nodes, edges);
    const selected = options.find((option) => option.value === "n4");
    expect(selected).toMatchObject({ upstream: false });
    expect(selected?.label).toContain("(not connected upstream)");

    branch.data.config = { ...branch.data.config, left_node: "legacy" };
    const legacyOptions = branchValueOptions(branch, nodes, edges);
    expect(legacyOptions.find((option) => option.value === "legacy")).toEqual({
      value: "legacy",
      label: "legacy (not connected upstream)",
      upstream: false,
    });
  });
});

describe("nextSelectedIdFromChanges", () => {
  it("returns undefined when there are no select changes", () => {
    expect(
      nextSelectedIdFromChanges("echo", [{ id: "echo", selected: true }], [
        { id: "echo", type: "position", dragging: true },
      ]),
    ).toBeUndefined();
  });

  it("tracks node selection changes emitted by React Flow", () => {
    expect(
      nextSelectedIdFromChanges(
        "echo",
        [
          { id: "echo", selected: true },
          { id: "report", selected: false },
        ],
        [
          { id: "echo", type: "select", selected: false },
          { id: "report", type: "select", selected: true },
        ],
      ),
    ).toBe("report");
  });

  it("clears selection when the active node is deselected with no other selected node", () => {
    expect(
      nextSelectedIdFromChanges(
        "echo",
        [
          { id: "echo", selected: true },
          { id: "report", selected: false },
        ],
        [{ id: "echo", type: "select", selected: false }],
      ),
    ).toBeNull();
  });

  it("falls back to a remaining selected node on multi-select deselection", () => {
    expect(
      nextSelectedIdFromChanges(
        "echo",
        [
          { id: "report", selected: true },
          { id: "echo", selected: true },
        ],
        [{ id: "echo", type: "select", selected: false }],
      ),
    ).toBe("report");
  });

  it("ignores deselection of a node that is not the active selection", () => {
    expect(
      nextSelectedIdFromChanges(
        "report",
        [
          { id: "echo", selected: false },
          { id: "report", selected: true },
        ],
        [{ id: "echo", type: "select", selected: false }],
      ),
    ).toBeUndefined();
  });
});
