// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OperatorPalette } from "@/components/OperatorPalette";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function mockMediaMatches(matches: boolean) {
  const media = {
    matches,
    media: "(max-width: 639px)",
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };
  window.matchMedia = vi.fn(() => media) as unknown as typeof window.matchMedia;
}

function renderPalette() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(OperatorPalette, {
        readOnly: false,
        nodeCount: 2,
        entries: [],
        onAdd: () => undefined,
      }),
    );
  });
  mounted.push({ root, container });
  const palette = container.querySelector(".operator-palette");
  const toggle = container.querySelector(".operator-palette__toggle");
  if (!(palette instanceof HTMLElement) || !(toggle instanceof HTMLButtonElement)) {
    throw new Error("Operator palette did not render");
  }
  return { container, palette, toggle };
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

describe("OperatorPalette", () => {
  it("leaves the phone default collapse to CSS in server markup", () => {
    const html = renderToString(
      createElement(OperatorPalette, {
        readOnly: false,
        nodeCount: 2,
        entries: [],
        onAdd: () => undefined,
      }),
    );

    expect(html).toContain('class="operator-palette"');
    expect(html).not.toContain("is-collapsed");
    expect(html).not.toContain("is-expanded");
    expect(html).toContain("operator-palette__toggle-icon--expand");
    expect(html).toContain("operator-palette__toggle-icon--collapse");
  });

  it("resolves the CSS phone default to collapsed and honours reader toggles", () => {
    mockMediaMatches(true);
    const { palette, toggle } = renderPalette();

    expect(palette.className).toBe("operator-palette is-collapsed");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    act(() => toggle.click());
    expect(palette.className).toBe("operator-palette is-expanded");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    act(() => toggle.click());
    expect(palette.className).toBe("operator-palette is-collapsed");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("starts expanded on desktop and keeps explicit collapse and expansion", () => {
    mockMediaMatches(false);
    const { palette, toggle } = renderPalette();

    expect(palette.className).toBe("operator-palette");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    act(() => toggle.click());
    expect(palette.className).toBe("operator-palette is-collapsed");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    act(() => toggle.click());
    expect(palette.className).toBe("operator-palette is-expanded");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });
});
