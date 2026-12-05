import { describe, expect, it } from "vitest";
import { autoLayout } from "@/lib/autoLayout";

function at(map: Map<string, { x: number; y: number }>, id: string) {
  const position = map.get(id);
  if (!position) throw new Error(`missing ${id}`);
  return position;
}

describe("autoLayout", () => {
  it("places a linear chain in left-to-right columns", () => {
    const map = autoLayout(
      [
        { id: "start", position: { x: 0, y: 0 } },
        { id: "b", position: { x: 0, y: 0 } },
        { id: "c", position: { x: 0, y: 0 } },
      ],
      [
        { source: "start", target: "b" },
        { source: "b", target: "c" },
      ],
    );
    expect(at(map, "start").x).toBeLessThan(at(map, "b").x);
    expect(at(map, "b").x).toBeLessThan(at(map, "c").x);
    expect(at(map, "b").y).toBe(at(map, "start").y);
  });

  it("puts parallel branches in the same column and stacks them", () => {
    const map = autoLayout(
      [
        { id: "start", position: { x: 0, y: 0 } },
        { id: "left", position: { x: 0, y: 40 } },
        { id: "right", position: { x: 0, y: 10 } },
        { id: "end", position: { x: 0, y: 0 } },
      ],
      [
        { source: "start", target: "left" },
        { source: "start", target: "right" },
        { source: "left", target: "end" },
        { source: "right", target: "end" },
      ],
    );
    expect(at(map, "left").x).toBe(at(map, "right").x);
    expect(at(map, "left").y).not.toBe(at(map, "right").y);
    expect(at(map, "end").x).toBeGreaterThan(at(map, "left").x);
    // The previous vertical order decides the stack: right was above left.
    expect(at(map, "right").y).toBeLessThan(at(map, "left").y);
  });

  it("keeps every node placeable when the graph has a cycle", () => {
    const map = autoLayout(
      [
        { id: "a", position: { x: 0, y: 0 } },
        { id: "b", position: { x: 0, y: 0 } },
      ],
      [
        { source: "a", target: "b" },
        { source: "b", target: "a" },
      ],
    );
    expect(map.size).toBe(2);
    expect(Number.isFinite(at(map, "a").x)).toBe(true);
    expect(Number.isFinite(at(map, "b").y)).toBe(true);
  });

  it("returns an empty map for an empty graph", () => {
    expect(autoLayout([], []).size).toBe(0);
  });
});
