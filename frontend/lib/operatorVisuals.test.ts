import { describe, expect, it } from "vitest";
import { formatShortDuration, operatorAccent } from "@/lib/operatorVisuals";

describe("operatorAccent", () => {
  it("gives every operator a distinct semantic colour", () => {
    const operators = [
      "start",
      "bash",
      "python",
      "python_branch",
      "ssh",
      "sql_execute",
      "sql_check",
      "sql_branch",
      "sql_export",
      "timedelta",
      "branch",
      "empty",
      "http",
      "sftp",
      "sftp_sensor",
      "sql_sensor",
      "external_task_sensor",
      "send_email",
      "trigger_task",
    ] as const;
    const accents = operators.map((operator) => operatorAccent(operator));
    expect(new Set(accents).size).toBe(operators.length);
    for (const accent of accents) expect(accent).toMatch(/^#[0-9a-f]{6}$/i);
  });
});

describe("formatShortDuration", () => {
  it("formats milliseconds, seconds and minutes compactly", () => {
    expect(formatShortDuration(820)).toBe("820ms");
    expect(formatShortDuration(4_200)).toBe("4.2s");
    expect(formatShortDuration(42_000)).toBe("42s");
    expect(formatShortDuration(128_000)).toBe("2m 08s");
  });

  it("refuses negative and non-finite values", () => {
    expect(formatShortDuration(-1)).toBe("—");
    expect(formatShortDuration(Number.NaN)).toBe("—");
  });
});

describe("branch operator accents", () => {
  it("gives a custom branch plugin the python_branch accent", () => {
    expect(operatorAccent("my_branch_plugin", "branch")).toBe(
      operatorAccent("python_branch"),
    );
  });

  it("keeps built-in accents even when a branch kind is supplied", () => {
    expect(operatorAccent("branch", "branch")).toBe(operatorAccent("branch"));
    expect(operatorAccent("python_branch", "branch")).toBe(
      operatorAccent("python_branch"),
    );
  });
});
