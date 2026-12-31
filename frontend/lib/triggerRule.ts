/**
 * Airflow-style node trigger rules.
 *
 * `all_success` is the default and is omitted from the stored definition so
 * older snapshots and newer ones share exactly the same shape. The other two
 * rules are branch joins and catch-all tails.
 */

export const TRIGGER_RULES = [
  "all_success",
  "none_failed_min_one_success",
  "all_done",
] as const;

export type TriggerRule = (typeof TRIGGER_RULES)[number];

export const DEFAULT_TRIGGER_RULE: TriggerRule = "all_success";

export function isTriggerRule(value: unknown): value is TriggerRule {
  return typeof value === "string" && (TRIGGER_RULES as readonly string[]).includes(value);
}

/** A stored value, or undefined when the node uses the default. */
export function readTriggerRule(raw: unknown): TriggerRule | undefined {
  return isTriggerRule(raw) && raw !== DEFAULT_TRIGGER_RULE ? raw : undefined;
}

/** The effective rule, including the default. */
export function triggerRuleOf(raw: unknown): TriggerRule {
  return isTriggerRule(raw) ? raw : DEFAULT_TRIGGER_RULE;
}

export function triggerRuleDescription(rule: TriggerRule): string {
  switch (rule) {
    case "none_failed_min_one_success":
      return "No direct upstream may fail or be cancelled and at least one must succeed. Skipped branch paths are ignored; if every upstream is skipped, the node is skipped too.";
    case "all_done":
      return "Run once every direct upstream finishes, even when one failed or was skipped. Useful for cleanup and notifications.";
    default:
      return "Run only when every direct upstream succeeded. A skipped upstream skips this node; a failed or cancelled upstream cancels it.";
  }
}

/** Compact canvas / run-detail badge; null for the default rule. */
export function triggerRuleBadge(raw: unknown): "join" | "all_done" | null {
  switch (triggerRuleOf(raw)) {
    case "none_failed_min_one_success":
      return "join";
    case "all_done":
      return "all_done";
    default:
      return null;
  }
}

export function triggerRuleOptionLabel(rule: TriggerRule): string {
  switch (rule) {
    case "none_failed_min_one_success":
      return "None failed, at least one succeeded (branch join)";
    case "all_done":
      return "All upstream finished";
    default:
      return "All upstream succeeded";
  }
}
