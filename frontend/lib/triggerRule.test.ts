import { describe, expect, it } from "vitest";
import { parseDefinition, serializeDefinition } from "@/lib/dagDefinition";
import {
  DEFAULT_TRIGGER_RULE,
  triggerRuleBadge,
  triggerRuleOf,
  triggerRuleOptionLabel,
} from "@/lib/triggerRule";

const base = {
  nodes: [
    { id: "start", operator: "start", display_name: "Start", position: { x: 0, y: 0 } },
    {
      id: "join",
      operator: "bash",
      display_name: "join",
      config: { command: "true" },
      pass_output_to_downstream: false,
      position: { x: 100, y: 0 },
    },
  ],
  edges: [],
};

describe("trigger rules", () => {
  it("defaults old definitions without the field to all_success", () => {
    const parsed = parseDefinition(base);
    expect(parsed.nodes[1].trigger_rule).toBeUndefined();
    expect(triggerRuleOf(parsed.nodes[1].trigger_rule)).toBe(DEFAULT_TRIGGER_RULE);
    expect(triggerRuleBadge(parsed.nodes[1].trigger_rule)).toBeNull();
  });

  it("keeps a non-default rule through parse and serialize", () => {
    const raw = {
      ...base,
      nodes: [
        base.nodes[0],
        { ...base.nodes[1], trigger_rule: "none_failed_min_one_success" },
      ],
    };
    const parsed = parseDefinition(raw);
    expect(parsed.nodes[1].trigger_rule).toBe("none_failed_min_one_success");
    expect(triggerRuleBadge(parsed.nodes[1].trigger_rule)).toBe("join");
    const stored = serializeDefinition(parsed);
    expect(stored.nodes[1].trigger_rule).toBe("none_failed_min_one_success");
  });

  it("omits the default rule from the stored definition", () => {
    const parsed = parseDefinition({
      ...base,
      nodes: [base.nodes[0], { ...base.nodes[1], trigger_rule: "all_success" }],
    });
    const stored = serializeDefinition(parsed);
    expect(stored.nodes[1]).not.toHaveProperty("trigger_rule");
  });

  it("labels the three selectable rules", () => {
    expect(triggerRuleOptionLabel("all_success")).toBe("All upstream succeeded");
    expect(triggerRuleOptionLabel("none_failed_min_one_success")).toBe(
      "None failed, at least one succeeded (branch join)",
    );
    expect(triggerRuleOptionLabel("all_done")).toBe("All upstream finished");
  });
});
