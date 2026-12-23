// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BrandMark } from "@/components/BrandMark";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("BrandMark", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  function render(version: string | null) {
    act(() => root.render(<BrandMark version={version} className="size-10" />));
  }

  it("renders the default TO tile when no custom icon is configured", () => {
    render(null);
    expect(container.textContent).toBe("TO");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="brand-mark"]')?.getAttribute("data-brand-icon-fallback")).toBe(
      "true",
    );
  });

  it("renders the versioned custom icon and falls back on image error", () => {
    render("abc123def456");
    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("src")).toBe("/api/system/brand-icon?v=abc123def456");
    expect(image?.getAttribute("alt")).toBe("TaskOps");
    expect(image?.className).toContain("object-contain");
    expect(image?.className).toContain("rounded");
    expect(image?.className).toContain("size-10");

    act(() => {
      image?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("TO");

    // A fresh version gets a fresh image attempt instead of staying failed.
    render("fed654cba321");
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/system/brand-icon?v=fed654cba321",
    );
  });
});
