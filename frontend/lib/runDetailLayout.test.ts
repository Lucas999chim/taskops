// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import {
  RUN_DETAIL_LAYOUT_DEFAULT_RATIO,
  RUN_DETAIL_LAYOUT_STORAGE_KEY,
  RUN_DETAIL_LEFT_RATIO_STORAGE_KEY,
  clampLeftRatio,
  readStoredLayoutMode,
  readStoredLeftRatio,
  writeStoredLayoutMode,
  writeStoredLeftRatio,
} from "@/lib/runDetailLayout";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe("run detail layout preferences", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("defaults to stacked and a 50/50 split when nothing is stored", () => {
    expect(readStoredLayoutMode()).toBe("stacked");
    expect(readStoredLeftRatio()).toBe(RUN_DETAIL_LAYOUT_DEFAULT_RATIO);
  });

  it("persists the selected layout and clamped ratio in localStorage", () => {
    writeStoredLayoutMode("split");
    writeStoredLeftRatio(0.64);
    expect(window.localStorage.getItem(RUN_DETAIL_LAYOUT_STORAGE_KEY)).toBe("split");
    expect(readStoredLayoutMode()).toBe("split");
    expect(readStoredLeftRatio()).toBeCloseTo(0.64);

    window.localStorage.setItem(RUN_DETAIL_LEFT_RATIO_STORAGE_KEY, "0.95");
    expect(readStoredLeftRatio()).toBe(0.7);
    window.localStorage.setItem(RUN_DETAIL_LEFT_RATIO_STORAGE_KEY, "not-a-number");
    expect(readStoredLeftRatio()).toBe(0.5);
  });

  it("falls back safely when storage access throws", () => {
    const blocked: Storage = {
      length: 0,
      clear: () => {
        throw new Error("blocked");
      },
      getItem: () => {
        throw new Error("blocked");
      },
      key: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readStoredLayoutMode(blocked)).toBe("stacked");
    expect(readStoredLeftRatio(blocked)).toBe(RUN_DETAIL_LAYOUT_DEFAULT_RATIO);
    expect(() => writeStoredLayoutMode("split", blocked)).not.toThrow();
    expect(() => writeStoredLeftRatio(0.6, blocked)).not.toThrow();
  });

  it("clamps ratios to 30-70 percent and preserves a 300px minimum pane width", () => {
    expect(clampLeftRatio(0.1)).toBe(0.3);
    expect(clampLeftRatio(0.9)).toBe(0.7);
    expect(clampLeftRatio(Number.NaN)).toBe(0.5);
    // A 1000px workspace keeps both panes at least 300px wide.
    expect(clampLeftRatio(0.2, 1000)).toBe(0.3);
    expect(clampLeftRatio(0.8, 1000)).toBe(0.7);
    expect(clampLeftRatio(0.4, 1000)).toBe(0.4);
    // A very narrow container cannot satisfy both: fall back to the default.
    expect(clampLeftRatio(0.4, 400)).toBe(0.5);
  });

  it("reads and writes through an injected storage object", () => {
    const storage = memoryStorage();
    writeStoredLayoutMode("split", storage);
    writeStoredLeftRatio(0.42, storage);
    expect(readStoredLayoutMode(storage)).toBe("split");
    expect(readStoredLeftRatio(storage)).toBeCloseTo(0.42);
  });
});
