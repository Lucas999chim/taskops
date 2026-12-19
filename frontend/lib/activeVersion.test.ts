import { describe, expect, it } from "vitest";

import {
  activeVersionOption,
  canArchiveVersion,
  defaultRunVersion,
  nextVersionNumber,
  parseVersionOptions,
  versionOptionLabel,
  type VersionOption,
} from "./activeVersion";

const rows: VersionOption[] = [
  { id: 30, version: 3, archived: false, is_active: false },
  { id: 20, version: 2, archived: false, is_active: true },
  { id: 10, version: 1, archived: true, is_active: false },
];

describe("activeVersion helpers", () => {
  it("parses only numeric version rows and normalizes flags", () => {
    const parsed = parseVersionOptions([
      { id: 2, version: 2, is_active: true },
      { id: "x", version: 1 },
      null,
      { id: 1, version: 1, archived: true },
    ]);
    expect(parsed).toEqual([
      { id: 2, version: 2, archived: false, is_active: true },
      { id: 1, version: 1, archived: true, is_active: false },
    ]);
    expect(parseVersionOptions({ detail: "nope" })).toEqual([]);
  });

  it("prefers the active version for the default run selection", () => {
    expect(activeVersionOption(rows)?.id).toBe(20);
    expect(defaultRunVersion(rows)?.id).toBe(20);
  });

  it("falls back to the newest non-archived version without an active flag", () => {
    const legacy = rows.map((row) => ({ ...row, is_active: false }));
    expect(activeVersionOption(legacy)).toBeNull();
    expect(defaultRunVersion(legacy)?.id).toBe(30);
    expect(defaultRunVersion([])).toBeNull();
  });

  it("labels active, normal and archived versions distinctly", () => {
    expect(versionOptionLabel(rows[0])).toBe("v3");
    expect(versionOptionLabel(rows[1])).toBe("v2 (Active)");
    expect(versionOptionLabel(rows[2])).toBe("v1 · Archived");
  });

  it("computes the next publish number from every version row", () => {
    expect(nextVersionNumber(rows)).toBe(4);
    expect(nextVersionNumber([])).toBe(1);
  });

  it("allows archiving only non-active, non-archived versions", () => {
    expect(canArchiveVersion(rows[0])).toBe(true);
    expect(canArchiveVersion(rows[1])).toBe(false);
    expect(canArchiveVersion(rows[2])).toBe(false);
    expect(canArchiveVersion(null)).toBe(false);
  });
});
