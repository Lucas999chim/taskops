import { describe, expect, it } from "vitest";

import { ACTION_LABEL, actionLabel } from "./AuditView";

const BACKEND_ACTIONS = [
  "trigger",
  "trigger_rejected",
  "schedule_updated",
  "clear",
  "clear_rejected",
  "execute",
  "stale_failed",
  "retention_sweep",
  "mark_success",
  "debug_prune",
  "version_activated",
  "audit_purged",
  "task_deleted",
  "task_acl_updated",
  "folder_created",
  "folder_updated",
  "folder_deleted",
  "folder_acl_updated",
  "team_created",
  "team_updated",
  "team_deleted",
  "team_member_added",
  "team_member_updated",
  "team_member_removed",
  "role_created",
  "role_updated",
  "role_reset",
  "role_deleted",
  "user_enabled",
  "user_disabled",
  "password_changed",
  "local_user_created",
  "local_user_updated",
  "local_user_deleted",
  "examples_visibility_changed",
  "api_docs_visibility_changed",
  "api_docs_visibility_reset",
  "connection_created",
  "connection_updated",
  "variable_created",
  "variable_updated",
  "variable_deleted",
  "task_imported",
  "task_cloned",
  "failure_alerts_updated",
  "alert_sent",
  "alert_failed",
  "sla_alert_sent",
  "sla_alert_failed",
  "scheduler_paused",
  "scheduler_resumed",
  "brand_icon_updated",
  "brand_icon_reset",
  "task_disabled",
  "task_enabled",
];

describe("audit action labels", () => {
  it("labels version_activated as Version activated", () => {
    expect(ACTION_LABEL.version_activated).toBe("Version activated");
    expect(actionLabel("version_activated")).toBe("Version activated");
  });

  it("labels role_reset as Role reset", () => {
    expect(ACTION_LABEL.role_reset).toBe("Role reset");
    expect(actionLabel("role_reset")).toBe("Role reset");
  });

  it("labels password_changed as Password changed", () => {
    expect(ACTION_LABEL.password_changed).toBe("Password changed");
    expect(actionLabel("password_changed")).toBe("Password changed");
  });

  it("labels task transfer actions for the audit table", () => {
    expect(ACTION_LABEL.task_imported).toBe("Task imported");
    expect(ACTION_LABEL.task_cloned).toBe("Task cloned");
    expect(actionLabel("task_imported")).toBe("Task imported");
    expect(actionLabel("task_cloned")).toBe("Task cloned");
  });

  it("labels failure alert audit actions", () => {
    expect(ACTION_LABEL.failure_alerts_updated).toBe("Failure alerts updated");
    expect(ACTION_LABEL.alert_sent).toBe("Alert sent");
    expect(ACTION_LABEL.alert_failed).toBe("Alert failed");
    expect(actionLabel("failure_alerts_updated")).toBe("Failure alerts updated");
    expect(actionLabel("alert_sent")).toBe("Alert sent");
    expect(actionLabel("alert_failed")).toBe("Alert failed");
    expect(ACTION_LABEL.sla_alert_sent).toBe("SLA alert sent");
    expect(ACTION_LABEL.sla_alert_failed).toBe("SLA alert failed");
    expect(actionLabel("sla_alert_sent")).toBe("SLA alert sent");
    expect(actionLabel("sla_alert_failed")).toBe("SLA alert failed");
  });

  it("labels task enabled switch audit actions", () => {
    expect(ACTION_LABEL.task_disabled).toBe("Task disabled");
    expect(ACTION_LABEL.task_enabled).toBe("Task enabled");
    expect(actionLabel("task_disabled")).toBe("Task disabled");
    expect(actionLabel("task_enabled")).toBe("Task enabled");
  });

  it("labels scheduler maintenance audit actions", () => {
    expect(ACTION_LABEL.scheduler_paused).toBe("Scheduler paused");
    expect(ACTION_LABEL.scheduler_resumed).toBe("Scheduler resumed");
    expect(actionLabel("scheduler_paused")).toBe("Scheduler paused");
    expect(actionLabel("scheduler_resumed")).toBe("Scheduler resumed");
  });

  it("labels brand icon audit actions", () => {
    expect(ACTION_LABEL.brand_icon_updated).toBe("Brand icon updated");
    expect(ACTION_LABEL.brand_icon_reset).toBe("Brand icon reset");
    expect(actionLabel("brand_icon_updated")).toBe("Brand icon updated");
    expect(actionLabel("brand_icon_reset")).toBe("Brand icon reset");
  });

  it("has a readable label for every backend audit action", () => {
    for (const action of BACKEND_ACTIONS) {
      const label = actionLabel(action);
      expect(label, action).not.toBe(action);
      expect(label, action).not.toContain("_");
    }
  });

  it("labels centralized variable audit actions", () => {
    expect(ACTION_LABEL.variable_created).toBe("Variable created");
    expect(ACTION_LABEL.variable_updated).toBe("Variable updated");
    expect(ACTION_LABEL.variable_deleted).toBe("Variable deleted");
    expect(actionLabel("variable_created")).toBe("Variable created");
    expect(actionLabel("variable_updated")).toBe("Variable updated");
    expect(actionLabel("variable_deleted")).toBe("Variable deleted");
  });

  it("humanizes unknown snake_case actions instead of leaking the raw key", () => {
    expect(actionLabel("future_version_action")).toBe("Future version action");
    expect(actionLabel("api_key_rotated")).toBe("API key rotated");
    expect(actionLabel("plain")).toBe("Plain");
  });
});
