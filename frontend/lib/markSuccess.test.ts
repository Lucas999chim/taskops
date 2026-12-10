import { describe, expect, it } from "vitest";

import { canMarkNodeSuccess, canMarkRunSuccess } from "./markSuccess";

const allowed = {
  inProgress: false,
  permissions: ["task.view", "task.clear"],
};

describe("mark success access", () => {
  it("allows both levels on a finished formal run with task.clear", () => {
    expect(canMarkNodeSuccess({ ...allowed, status: "failed" })).toBe(true);
    expect(
      canMarkRunSuccess({
        ...allowed,
        status: "failed",
        debug: false,
        dryRun: false,
      }),
    ).toBe(true);
  });

  it("rejects queued and running runs", () => {
    expect(canMarkNodeSuccess({ ...allowed, inProgress: true })).toBe(false);
    expect(
      canMarkRunSuccess({ ...allowed, status: "running", inProgress: true }),
    ).toBe(false);
  });

  it("rejects debug and dry runs at both levels", () => {
    expect(canMarkNodeSuccess({ ...allowed, debug: true })).toBe(false);
    expect(canMarkNodeSuccess({ ...allowed, dryRun: true })).toBe(false);
    expect(canMarkRunSuccess({ ...allowed, debug: true })).toBe(false);
    expect(canMarkRunSuccess({ ...allowed, dryRun: true })).toBe(false);
  });

  it("hides run-level Mark Success once the run already succeeded", () => {
    expect(canMarkNodeSuccess({ ...allowed, status: "success" })).toBe(true);
    expect(canMarkRunSuccess({ ...allowed, status: "success" })).toBe(false);
  });

  it("requires task.clear unless legacy owner mutation applies", () => {
    expect(
      canMarkNodeSuccess({ inProgress: false, permissions: ["task.view"] }),
    ).toBe(false);
    expect(
      canMarkNodeSuccess({
        inProgress: false,
        permissions: ["task.view"],
        legacyMutate: true,
      }),
    ).toBe(true);
  });
});
