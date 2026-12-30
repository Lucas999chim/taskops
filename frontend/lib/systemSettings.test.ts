import { describe, expect, it } from "vitest";

import {
  boundedSchedulerReason,
  examplesToggleMessage,
  formatPausedAt,
  oracleDriverMismatchMessage,
  oracleDriverModeLabel,
  oracleDriverWorkerLabel,
  readExamplesSetting,
  readOracleDriverMode,
  readOracleDriverStatus,
  readSchedulerMaintenance,
  schedulerMaintenanceMessage,
  SCHEDULER_REASON_MAX_CHARS,
} from "@/lib/systemSettings";

describe("readExamplesSetting", () => {
  it("reads the boolean from the admin payload", () => {
    expect(readExamplesSetting({ show_builtin_examples: true })).toBe(true);
    expect(readExamplesSetting({ show_builtin_examples: false })).toBe(false);
  });

  it("rejects a missing or non-boolean value", () => {
    expect(readExamplesSetting(null)).toBeNull();
    expect(readExamplesSetting({})).toBeNull();
    expect(readExamplesSetting({ show_builtin_examples: "yes" })).toBeNull();
    expect(readExamplesSetting({ show_builtin_examples: 1 })).toBeNull();
  });
});

describe("examplesToggleMessage", () => {
  it("names the state the switch just applied", () => {
    expect(examplesToggleMessage(true)).toContain("visible");
    expect(examplesToggleMessage(false)).toContain("hidden");
  });
});

describe("readSchedulerMaintenance", () => {
  it("reads the paused state, bounded reason, actor and timestamp", () => {
    expect(
      readSchedulerMaintenance({
        paused: true,
        reason: "DB upgrade",
        paused_by: "admin",
        paused_at: "2026-10-15T08:00:00",
        block_manual_triggers: true,
      }),
    ).toEqual({
      paused: true,
      reason: "DB upgrade",
      paused_by: "admin",
      paused_at: "2026-10-15T08:00:00",
      block_manual_triggers: true,
    });
    expect(readSchedulerMaintenance({ paused: true, reason: "x".repeat(400) })?.reason).toHaveLength(
      SCHEDULER_REASON_MAX_CHARS,
    );
  });

  it("fills optional fields and rejects a payload without a boolean paused flag", () => {
    expect(readSchedulerMaintenance({ paused: false })).toEqual({
      paused: false,
      reason: "",
      paused_by: null,
      paused_at: null,
      block_manual_triggers: false,
    });
    expect(readSchedulerMaintenance(null)).toBeNull();
    expect(readSchedulerMaintenance({})).toBeNull();
    expect(readSchedulerMaintenance({ paused: "true" })).toBeNull();
  });
});

describe("scheduler maintenance helpers", () => {
  it("trims and bounds the reason without changing short text", () => {
    expect(boundedSchedulerReason("  DB upgrade  ")).toBe("DB upgrade");
    expect(boundedSchedulerReason("x".repeat(400))).toHaveLength(SCHEDULER_REASON_MAX_CHARS);
  });

  it("names the maintenance state in user-facing messages", () => {
    expect(schedulerMaintenanceMessage(true)).toBe("Scheduled runs paused");
    expect(schedulerMaintenanceMessage(false)).toBe("Schedules resumed");
  });

  it("treats a naive server timestamp as UTC", () => {
    const expected = new Date("2026-10-15T08:00:00Z").toLocaleString("en-US", { hour12: false });
    expect(formatPausedAt("2026-10-15T08:00:00")).toBe(expected);
    expect(formatPausedAt("2026-10-15T08:00:00+00:00")).toBe(expected);
    expect(formatPausedAt("2026-10-15T16:00:00+08:00")).toBe(expected);
    expect(formatPausedAt(null)).toBe("");
    expect(formatPausedAt("not-a-date")).toBe("not-a-date");
  });
});

describe("oracle driver mode helpers", () => {
  it("accepts only thin or thick from the system health payload", () => {
    expect(readOracleDriverMode({ oracle_driver_mode: "thin" })).toBe("thin");
    expect(readOracleDriverMode({ oracle_driver_mode: "thick" })).toBe("thick");
    expect(readOracleDriverMode({ oracle_driver_mode: "other" })).toBeNull();
    expect(readOracleDriverMode({})).toBeNull();
    expect(readOracleDriverMode(null)).toBeNull();
  });

  it("formats display labels for thin and thick modes", () => {
    expect(oracleDriverModeLabel("thin")).toBe("Thin");
    expect(oracleDriverModeLabel("thick")).toBe("Thick");
  });

  it("reads worker mode and mismatch state from the health payload", () => {
    expect(
      readOracleDriverStatus({
        oracle_driver_mode: "thin",
        worker_oracle_driver_mode: "thick",
        oracle_driver_mismatch: true,
      }),
    ).toEqual({
      mode: "thin",
      workerMode: "thick",
      workerModes: ["thick"],
      mismatch: true,
    });
    expect(
      readOracleDriverStatus({
        oracle_driver_mode: "thick",
        worker_oracle_driver_mode: null,
      }),
    ).toEqual({ mode: "thick", workerMode: null, workerModes: [], mismatch: false });
    expect(readOracleDriverStatus({ oracle_driver_mode: "other" })).toBeNull();
  });

  it("summarizes single-thin, single-thick and mixed active workers", () => {
    const singleThin = readOracleDriverStatus({
      oracle_driver_mode: "thin",
      worker_oracle_driver_mode: "thin",
      worker_oracle_driver_modes: {
        "worker-a": { mode: "thin", seen_at: "2026-12-30T00:00:00+00:00" },
      },
      oracle_driver_mismatch: false,
    });
    expect(singleThin).toEqual({
      mode: "thin",
      workerMode: "thin",
      workerModes: ["thin"],
      mismatch: false,
    });
    expect(
      oracleDriverWorkerLabel(singleThin?.workerMode, singleThin?.workerModes),
    ).toBe("Thin");

    const singleThick = readOracleDriverStatus({
      oracle_driver_mode: "thin",
      worker_oracle_driver_mode: "thick",
      worker_oracle_driver_modes: [
        { mode: "thick", seen_at: "2026-12-30T00:00:00+00:00" },
      ],
      oracle_driver_mismatch: true,
    });
    expect(singleThick).toEqual({
      mode: "thin",
      workerMode: "thick",
      workerModes: ["thick"],
      mismatch: true,
    });
    expect(
      oracleDriverWorkerLabel(singleThick?.workerMode, singleThick?.workerModes),
    ).toBe("Thick");

    const mixed = readOracleDriverStatus({
      oracle_driver_mode: "thin",
      worker_oracle_driver_mode: "thin",
      worker_oracle_driver_modes: {
        "worker-thin": { mode: "thin", seen_at: "2026-12-30T00:00:01+00:00" },
        "worker-thick": { mode: "thick", seen_at: "2026-12-30T00:00:00+00:00" },
      },
      oracle_driver_mismatch: true,
    });
    expect(mixed).toEqual({
      mode: "thin",
      workerMode: null,
      workerModes: ["thin", "thick"],
      mismatch: true,
    });
    expect(oracleDriverWorkerLabel(mixed?.workerMode, mixed?.workerModes)).toBe(
      "Mixed (Thin + Thick)",
    );
    const message = oracleDriverMismatchMessage(
      mixed?.mode,
      mixed?.workerMode,
      mixed?.workerModes,
    );
    expect(message).toContain("API runs in Thin mode");
    expect(message).toContain("workers run in mixed Thin + Thick modes");
    expect(message).not.toContain("workers run in Thin mode.");
  });

  it("builds a clear API/worker mismatch warning", () => {
    const message = oracleDriverMismatchMessage("thin", "thick");
    expect(message).toContain("API runs in Thin mode");
    expect(message).toContain("workers run in Thick mode");
    expect(message).toContain("ORACLE_CLIENT_LIB_DIR");
    expect(oracleDriverMismatchMessage("thin", null)).toContain("a different");
    expect(
      oracleDriverMismatchMessage("thick", null, ["thin", "thick"]),
    ).toContain("workers run in mixed Thin + Thick modes");
  });
});
