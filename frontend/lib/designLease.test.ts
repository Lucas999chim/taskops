import { describe, expect, it } from "vitest";

import {
  designLockRejection,
  leaseBanner,
  leaseEditable,
  leaseStep,
  type LeasePhase,
} from "@/lib/designLease";

const editing: LeasePhase = { kind: "editing", lastOkAt: 1000 };

describe("design lease scope", () => {
  it("releases the lease when the Design pane goes out of scope", () => {
    const step = leaseStep(editing, { type: "scope", inScope: false, archived: false });
    expect(step.phase.kind).toBe("paused");
    expect(step.effect).toBe("release");
    expect(leaseEditable(step.phase)).toBe(false);
  });

  it("claims again when the Design pane returns to scope", () => {
    const paused: LeasePhase = { kind: "paused" };
    const step = leaseStep(paused, { type: "scope", inScope: true, archived: false });
    expect(step.phase.kind).toBe("claiming");
    expect(step.effect).toBe("claim");
  });

  it("does not claim while paused and does not release twice on leave", () => {
    const paused: LeasePhase = { kind: "paused" };
    expect(leaseStep(paused, { type: "scope", inScope: false, archived: false })).toEqual({
      phase: paused,
      effect: "none",
    });
    expect(leaseStep(paused, { type: "leave" })).toEqual({
      phase: { kind: "closed" },
      effect: "none",
    });
  });

  it("does not release on leave from loading or archive phases", () => {
    expect(leaseStep({ kind: "loading" }, { type: "leave" })).toEqual({
      phase: { kind: "closed" },
      effect: "none",
    });
    expect(leaseStep({ kind: "archive" }, { type: "leave" })).toEqual({
      phase: { kind: "closed" },
      effect: "none",
    });
  });

  it("releases an active lease on page leave", () => {
    expect(leaseStep(editing, { type: "leave" })).toEqual({
      phase: { kind: "closed" },
      effect: "release",
    });
  });

  it("explains a lost lease instead of returning a blank rejection", () => {
    expect(
      designLockRejection({ detail: { message: "design lease lost", reason: "lease_lost" } }),
    ).toMatch(/edit lock was lost/i);
  });

  it("shows a read-only warning with the holder name only while watching", () => {
    expect(leaseBanner({ kind: "watching", holder: "alice" })).toEqual({
      tone: "other",
      text: "alice is editing — canvas is read-only until they leave.",
    });
    expect(leaseBanner(editing)).toBeNull();
    expect(leaseBanner({ kind: "loading" })).toBeNull();
    expect(leaseBanner({ kind: "claiming" })).toBeNull();
    expect(leaseBanner({ kind: "syncing", grantedAt: 1000 })).toBeNull();
    expect(leaseBanner({ kind: "archive" })).toBeNull();
    expect(leaseBanner({ kind: "paused" })).toBeNull();
    expect(leaseBanner({ kind: "closed" })).toBeNull();
  });
});
