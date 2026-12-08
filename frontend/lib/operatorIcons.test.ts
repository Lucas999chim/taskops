import { describe, expect, it } from "vitest";

import { LUCIDE_ICON_NAMES, lucideIconName } from "@/lib/operatorIcons";

describe("lucideIconName", () => {
  it("matches whitelisted names case-insensitively", () => {
    expect(lucideIconName("Sparkles")).toBe("sparkles");
    expect(lucideIconName("  database ")).toBe("database");
  });

  it("returns null for an unknown or empty icon so the glyph falls back to Puzzle", () => {
    expect(lucideIconName("DefinitelyNotAnIcon")).toBeNull();
    expect(lucideIconName("")).toBeNull();
    expect(lucideIconName(null)).toBeNull();
    expect(LUCIDE_ICON_NAMES).toContain("Puzzle");
  });
});
