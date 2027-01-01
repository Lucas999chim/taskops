import { describe, expect, it } from "vitest";

import { snapshotFlow } from "@/components/RunSnapshotDiagram";
import { isLabeledBranchNode } from "@/lib/dagFlow";

describe("RunSnapshotDiagram sql_branch handles", () => {
  it("preserves config so boolean sql_branch nodes are treated as labeled branches", () => {
    const flow = snapshotFlow(
      {
        nodes: [
          {
            id: "check",
            display_name: "Check rows",
            operator: "sql_branch",
            config: { mode: "boolean", data_source: "pg", sql: "SELECT 1" },
            position: { x: 0, y: 0 },
          },
          {
            id: "route",
            display_name: "Route",
            operator: "sql_branch",
            config: { mode: "node_id", data_source: "pg", sql: "SELECT 'yes'" },
            position: { x: 0, y: 120 },
          },
          {
            id: "yes",
            display_name: "Yes",
            operator: "bash",
            config: { command: "echo yes" },
            position: { x: 240, y: 0 },
          },
          {
            id: "no",
            display_name: "No",
            operator: "bash",
            config: { command: "echo no" },
            position: { x: 240, y: 120 },
          },
        ],
        edges: [
          { source: "check", target: "yes", label: "true" },
          { source: "check", target: "no", label: "false" },
          { source: "route", target: "yes" },
        ],
      },
      [],
      null,
    );

    const boolNode = flow.nodes.find((node) => node.id === "check")!;
    const routeNode = flow.nodes.find((node) => node.id === "route")!;
    expect(isLabeledBranchNode(boolNode)).toBe(true);
    expect(boolNode.data.control).toBe(false);
    expect(isLabeledBranchNode(routeNode)).toBe(false);

    expect(flow.edges.find((edge) => edge.id === "check->yes")?.sourceHandle).toBe("true");
    expect(flow.edges.find((edge) => edge.id === "check->no")?.sourceHandle).toBe("false");
    expect(flow.edges.find((edge) => edge.id === "route->yes")?.sourceHandle).toBeUndefined();
  });

  it("lays out vertical snapshots top-to-bottom with separate branch siblings", () => {
    const definition = {
      nodes: [
        {
          id: "start",
          display_name: "Start",
          operator: "start",
          config: {},
          position: { x: 40, y: 100 },
        },
        {
          id: "gate",
          display_name: "Gate",
          operator: "python_branch",
          config: { code: 'print("BRANCH \\"left\\"")' },
          position: { x: 300, y: 100 },
        },
        {
          id: "true_step",
          display_name: "True step",
          operator: "bash",
          config: { command: "echo true" },
          position: { x: 560, y: 40 },
        },
        {
          id: "false_step",
          display_name: "False step",
          operator: "bash",
          config: { command: "echo false" },
          position: { x: 560, y: 200 },
        },
        {
          id: "join",
          display_name: "Join",
          operator: "bash",
          config: { command: "echo join" },
          position: { x: 820, y: 100 },
        },
      ],
      edges: [
        { source: "start", target: "gate" },
        { source: "gate", target: "true_step" },
        { source: "gate", target: "false_step" },
        { source: "true_step", target: "join" },
        { source: "false_step", target: "join" },
      ],
    };
    const flow = snapshotFlow(definition, [], null, "vertical");
    const position = (id: string) => flow.nodes.find((node) => node.id === id)!.position;
    expect(position("start").y).toBeLessThan(position("gate").y);
    expect(position("gate").y).toBeLessThan(position("true_step").y);
    expect(position("gate").y).toBeLessThan(position("false_step").y);
    expect(position("true_step").y).toBe(position("false_step").y);
    expect(position("true_step").x).toBeLessThan(position("false_step").x);
    // 300px apart clears the 264px maximum width of an operator card.
    expect(position("false_step").x - position("true_step").x).toBeGreaterThanOrEqual(264);
    expect(position("true_step").y).toBeLessThan(position("join").y);
    expect(position("false_step").y).toBeLessThan(position("join").y);
    expect(flow.nodes.every((node) => node.data.orientation === "vertical")).toBe(true);

    const horizontal = snapshotFlow(definition, [], null);
    expect(horizontal.nodes.find((node) => node.id === "gate")!.position).toEqual({ x: 300, y: 100 });
    expect(horizontal.nodes.every((node) => node.data.orientation === "horizontal")).toBe(true);
  });

  it("carries manual mark metadata into the snapshot node data", () => {
    const flow = snapshotFlow(
      {
        nodes: [
          {
            id: "n",
            display_name: "Marked node",
            operator: "bash",
            config: { command: "exit 1" },
            position: { x: 0, y: 0 },
          },
        ],
        edges: [],
      },
      [
        {
          id: 7,
          node_id: "n",
          attempt_number: 1,
          status: "success",
          read_only: true,
          marked_success_by: "alice",
          marked_success_at: "2026-12-31T04:00:00Z",
        },
      ],
      null,
    );
    const node = flow.nodes.find((item) => item.id === "n")!;
    expect(node.data.markedSuccessBy).toBe("alice");
    expect(node.data.markedSuccessAt).toBe("2026-12-31T04:00:00Z");
  });
});
