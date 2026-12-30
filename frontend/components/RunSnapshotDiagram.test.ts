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
