import { describe, expect, it } from "vitest";

import {
  attemptForNode,
  attemptStatusColor,
  canvasTone,
  canvasToneLabel,
  failureCauseLabel,
  isControlAttempt,
  retryLabel,
  snapshotNodeBorder,
  triggerChildRunId,
  type AttemptRef,
} from "./attemptStatus";

function attempt(overrides: Partial<AttemptRef>): AttemptRef {
  return {
    id: 1,
    node_id: "node",
    attempt_number: 1,
    status: "queued",
    read_only: false,
    ...overrides,
  };
}

describe("attemptForNode", () => {
  it("prefers a retry row over the failed original for the same generation", () => {
    const original = attempt({ id: 1, status: "failed", retry_index: 0 });
    const retry = attempt({ id: 2, status: "success", retry_index: 1 });
    expect(attemptForNode([original, retry], "node")?.id).toBe(2);
  });

  it("keeps a later Clear generation above an earlier retry", () => {
    const retry = attempt({ id: 2, attempt_number: 1, retry_index: 3, status: "success" });
    const cleared = attempt({ id: 3, attempt_number: 2, retry_index: 0, status: "running" });
    expect(attemptForNode([retry, cleared], "node")?.id).toBe(3);
  });

  it("still prefers a writable row over a read-only one", () => {
    const closed = attempt({ id: 1, read_only: true, status: "failed" });
    const open = attempt({ id: 2, read_only: false, status: "queued" });
    expect(attemptForNode([closed, open], "node")?.id).toBe(2);
  });
});

describe("node display helpers", () => {
  it("labels failure causes without adding a status", () => {
    expect(failureCauseLabel("timeout")).toBe("Timed out");
    expect(failureCauseLabel("cancelled")).toBe("Cancelled");
    expect(failureCauseLabel("operator_failed")).toBeNull();
    expect(failureCauseLabel(null)).toBeNull();
  });

  it("shows a retry label only after the first attempt", () => {
    expect(retryLabel(0)).toBeNull();
    expect(retryLabel(2)).toBe("retry 2");
  });

  it("recognises control attempts from the additive field", () => {
    expect(isControlAttempt(attempt({ node_class: "control" }))).toBe(true);
    expect(isControlAttempt(attempt({ node_class: "executable" }))).toBe(false);
    expect(isControlAttempt(null)).toBe(false);
  });
});

describe("triggerChildRunId", () => {
  it("reads the persisted trigger_task child run id", () => {
    expect(triggerChildRunId(attempt({ sensor_state: { child_run_id: 17 } }))).toBe(17);
    expect(triggerChildRunId(attempt({ sensor_state: { child_run_id: "18" } }))).toBe(18);
    expect(triggerChildRunId(attempt({ sensor_state: { child_run_id: 0 } }))).toBeNull();
    expect(triggerChildRunId(attempt({ sensor_state: { child_run_id: "x" } }))).toBeNull();
    expect(triggerChildRunId(attempt({ sensor_state: null }))).toBeNull();
    expect(triggerChildRunId(null)).toBeNull();
  });
});

describe("skipped status helpers", () => {
  it("gives skipped its own tone, label, and neutral border color", () => {
    expect(canvasTone("skipped", false)).toBe("skipped");
    expect(canvasTone("skipped", true)).toBe("skipped");
    expect(canvasToneLabel("skipped")).toBe("Skipped");
    expect(attemptStatusColor("skipped")).toBe("#64748B");
    expect(snapshotNodeBorder("skipped")).toEqual({ color: "#64748b", dashed: false });
    expect(snapshotNodeBorder("skipped").color).not.toBe(snapshotNodeBorder("cancelled").color);
    expect(snapshotNodeBorder("skipped").color).not.toBe(snapshotNodeBorder("failed").color);
    expect(snapshotNodeBorder("skipped").color).not.toBe(snapshotNodeBorder("success").color);
  });
});
