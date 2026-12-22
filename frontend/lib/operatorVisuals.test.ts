import { describe, expect, it } from "vitest";
import { OPERATORS } from "@/lib/dagDefinition";
import { formatShortDuration, operatorAccent } from "@/lib/operatorVisuals";

const ALL_OPERATORS = ["start", ...OPERATORS] as const;

describe("operatorAccent", () => {
  it("gives all 20 built-in operators a distinct semantic colour", () => {
    expect(ALL_OPERATORS).toHaveLength(20);
    expect(new Set(ALL_OPERATORS).size).toBe(20);
    const accents = ALL_OPERATORS.map((operator) => operatorAccent(operator));
    expect(new Set(accents).size).toBe(ALL_OPERATORS.length);
    for (const accent of accents) expect(accent).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("gives custom plugins a deterministic fallback colour distinct from built-ins", () => {
    const builtinAccents = new Set(ALL_OPERATORS.map((operator) => operatorAccent(operator)));
    const customIds = ["my_plugin", "example_echo", "removed_plugin_x", "custom_operator"];
    for (const id of customIds) {
      const accent = operatorAccent(id);
      expect(accent).toMatch(/^#[0-9a-f]{6}$/i);
      expect(operatorAccent(id)).toBe(accent);
      expect(builtinAccents.has(accent), id).toBe(false);
    }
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
