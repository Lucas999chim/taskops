import { describe, expect, it } from "vitest";

import { lastPage, pagePath, parsePage, type PageMeta } from "./pagination";

describe("pagePath", () => {
  it("adds the query string to a bare path", () => {
    expect(pagePath("/tasks", 1)).toBe("/tasks?limit=50&offset=0");
  });

  it("turns the page into an offset", () => {
    expect(pagePath("/tasks", 3, 20)).toBe("/tasks?limit=20&offset=40");
  });

  it("appends to a path that already has a query", () => {
    expect(pagePath("/runs?status=ok", 2, 10)).toBe(
      "/runs?status=ok&limit=10&offset=10",
    );
  });

  it("never goes below offset zero", () => {
    expect(pagePath("/tasks", 0, 25)).toBe("/tasks?limit=25&offset=0");
    expect(pagePath("/tasks", -4, 25)).toBe("/tasks?limit=25&offset=0");
  });
});

describe("lastPage", () => {
  it("is at least one page", () => {
    expect(lastPage(0, 50)).toBe(1);
    expect(lastPage(1, 50)).toBe(1);
  });

  it("rounds a partial page up", () => {
    expect(lastPage(51, 50)).toBe(2);
    expect(lastPage(100, 50)).toBe(2);
    expect(lastPage(101, 50)).toBe(3);
  });

  it("falls back to one page for a non-positive limit", () => {
    expect(lastPage(120, 0)).toBe(1);
    expect(lastPage(120, -1)).toBe(1);
  });
});

describe("parsePage", () => {
  const readItem = (item: unknown): string | null =>
    typeof item === "string" ? item : null;

  it("reads the items and maps the meta", () => {
    const parsed = parsePage(
      { items: ["a", "b"], total: 2, limit: 50, offset: 0, has_more: false },
      readItem,
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.items).toEqual(["a", "b"]);
    const meta: PageMeta = parsed!.meta;
    expect(meta).toEqual({ total: 2, limit: 50, offset: 0, hasMore: false });
  });

  it("rejects a body that is not an object", () => {
    expect(parsePage(null, readItem)).toBeNull();
    expect(parsePage("nope", readItem)).toBeNull();
  });

  it("rejects a body with a missing or wrong-typed field", () => {
    expect(
      parsePage({ items: [], total: 0, limit: 50, offset: 0 }, readItem),
    ).toBeNull();
    expect(
      parsePage(
        { items: [], total: "0", limit: 50, offset: 0, has_more: false },
        readItem,
      ),
    ).toBeNull();
  });

  it("rejects a page when one item does not parse", () => {
    expect(
      parsePage(
        { items: ["a", 7], total: 2, limit: 50, offset: 0, has_more: false },
        readItem,
      ),
    ).toBeNull();
  });
});
