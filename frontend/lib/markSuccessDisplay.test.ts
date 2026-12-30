import { describe, expect, it } from "vitest";

import {
  formatMarkActors,
  manualMarkTooltip,
  markedRunSummary,
  readManualMarks,
  runMarkHeaderLabel,
  runMiniManualMarks,
  singleNodeManualMarks,
} from "./markSuccessDisplay";
import { formatInMacau } from "./runDisplay";

const AT = "2026-12-31T04:00:00Z";
const TIME = formatInMacau(AT);

describe("manual mark display helpers", () => {
  it("reads clean payloads and treats legacy or malformed values as absent", () => {
    expect(readManualMarks(null)).toBeNull();
    expect(readManualMarks({})).toBeNull();
    expect(readManualMarks({ is_marked_success: true })).toEqual({
      is_marked_success: true,
      scope: null,
      marked_nodes_count: 0,
      actors: [],
      latest_marked_at: null,
    });
    expect(
      readManualMarks({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 2,
        actors: ["alice", "bob", 42],
        latest_marked_at: AT,
      }),
    ).toEqual({
      is_marked_success: true,
      scope: "nodes",
      marked_nodes_count: 2,
      actors: ["alice", "bob"],
      latest_marked_at: AT,
    });
    expect(
      readManualMarks({
        is_marked_success: true,
        scope: "run",
        marked_nodes_count: 0,
        actors: ["admin"],
        latest_marked_at: AT,
        nodes: [{ node_id: "a", marked_by: "alice", marked_at: AT }],
      })?.nodes,
    ).toEqual([{ node_id: "a", marked_by: "alice", marked_at: AT }]);
  });

  it("caps long actor lists at two names plus a remainder count", () => {
    expect(formatMarkActors(["alice"])).toBe("alice");
    expect(formatMarkActors(["alice", "bob", "carol"])).toBe("alice, bob, carol");
    expect(formatMarkActors(["alice", "bob", "carol", "dave"])).toBe("alice, bob +2");
    expect(formatMarkActors(["alice", "alice", "bob"])).toBe("alice, bob");
  });

  it("formats run-level, single-node, and multi-actor tooltips", () => {
    expect(
      manualMarkTooltip({
        is_marked_success: true,
        scope: "run",
        marked_nodes_count: 0,
        actors: ["admin"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked run success by admin · ${TIME}`);

    expect(
      manualMarkTooltip({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 1,
        actors: ["alice"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked by alice · ${TIME}`);

    expect(
      manualMarkTooltip({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 2,
        actors: ["alice"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked by alice (2 nodes) · ${TIME}`);

    expect(
      manualMarkTooltip({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 3,
        actors: ["alice", "bob", "carol"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked (3 nodes) · alice, bob, carol · latest ${TIME}`);

    expect(
      manualMarkTooltip({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 4,
        actors: ["alice", "bob", "carol", "dave"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked (4 nodes) · alice, bob +2 · latest ${TIME}`);
  });

  it("formats the run header label without internal wording", () => {
    expect(
      runMarkHeaderLabel({
        is_marked_success: true,
        scope: "run",
        marked_nodes_count: 0,
        actors: ["admin"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked by admin · ${TIME}`);
    expect(
      runMarkHeaderLabel({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 2,
        actors: ["alice"],
        latest_marked_at: AT,
      }),
    ).toBe(`Marked by alice (2 nodes) · ${TIME}`);
    expect(
      runMarkHeaderLabel({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 2,
        actors: ["alice", "bob"],
        latest_marked_at: AT,
      }),
    ).toBe("Marked (2 nodes) · alice, bob");
    expect(
      runMarkHeaderLabel({
        is_marked_success: false,
        scope: null,
        marked_nodes_count: 0,
        actors: [],
        latest_marked_at: null,
      }),
    ).toBeNull();
    expect(runMarkHeaderLabel(singleNodeManualMarks("a", null, null))).toBeNull();
    expect(runMarkHeaderLabel(singleNodeManualMarks("a", "alice", null))).toBe(
      `Marked by alice · ${formatInMacau(null)}`,
    );
  });

  it("builds dashboard summaries and single-node marks", () => {
    const single = singleNodeManualMarks("a", "alice", AT);
    expect(single).toEqual({
      is_marked_success: true,
      scope: "nodes",
      marked_nodes_count: 1,
      actors: ["alice"],
      latest_marked_at: AT,
      nodes: [{ node_id: "a", marked_by: "alice", marked_at: AT }],
    });
    expect(markedRunSummary(single)).toBe("Marked by alice");
    expect(
      markedRunSummary({
        is_marked_success: true,
        scope: "nodes",
        marked_nodes_count: 4,
        actors: ["alice", "bob", "carol", "dave"],
        latest_marked_at: AT,
      }),
    ).toBe("Marked by alice, bob +2");
    expect(
      runMiniManualMarks({
        status: "success",
        is_marked_success: true,
        marked_success_actors: ["admin"],
        marked_success_at: AT,
      }),
    ).toEqual({
      is_marked_success: true,
      scope: "run",
      marked_nodes_count: 0,
      actors: ["admin"],
      latest_marked_at: AT,
    });
    expect(runMiniManualMarks({ is_marked_success: false })).toBeNull();
    expect(runMiniManualMarks(null)).toBeNull();
  });
});
