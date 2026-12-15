import { describe, expect, it } from "vitest";

import {
  HISTORY_LIMIT,
  pushFutureSnapshot,
  pushPastSnapshot,
  restoredSelection,
} from "@/lib/editHistory";

describe("edit history helpers", () => {
  it("caps the past stack at the history limit", () => {
    let past: number[] = [];
    for (let step = 0; step < HISTORY_LIMIT + 10; step += 1) {
      past = pushPastSnapshot(past, step);
    }
    expect(past).toHaveLength(HISTORY_LIMIT);
    expect(past[0]).toBe(10);
    expect(past[past.length - 1]).toBe(HISTORY_LIMIT + 9);
  });

  it("puts the newest snapshot first in the future stack and caps it", () => {
    let future: number[] = [];
    for (let step = 0; step < HISTORY_LIMIT + 5; step += 1) {
      future = pushFutureSnapshot(future, step);
    }
    expect(future).toHaveLength(HISTORY_LIMIT);
    expect(future[0]).toBe(HISTORY_LIMIT + 4);
  });

  it("restores a selection only when the node still exists", () => {
    const nodes = [{ id: "start" }, { id: "n2" }];
    expect(restoredSelection("n2", nodes)).toBe("n2");
    expect(restoredSelection("missing", nodes)).toBeNull();
    expect(restoredSelection(null, nodes)).toBeNull();
  });
});
