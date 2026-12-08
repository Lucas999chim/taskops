import { describe, expect, it } from "vitest";

import { examplesToggleMessage, readExamplesSetting } from "@/lib/systemSettings";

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
