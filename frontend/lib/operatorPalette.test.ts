// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OperatorPalette } from "@/components/OperatorPalette";
import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";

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

function renderPalette(options: {
  entries?: readonly OperatorCatalogEntry[];
  readOnly?: boolean;
  onAdd?: (operator: string) => void;
} = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(OperatorPalette, {
        readOnly: options.readOnly ?? false,
        nodeCount: 2,
        entries: options.entries ?? [],
        onAdd: options.onAdd ?? (() => undefined),
      }),
    );
  });
  mounted.push({ root, container });
  const palette = container.querySelector(".operator-palette");
  const collapse = container.querySelector(".operator-palette__toggle--collapse");
  const expand = container.querySelector(".operator-palette__toggle--expand");
  if (
    !(palette instanceof HTMLElement) ||
    !(collapse instanceof HTMLButtonElement) ||
    !(expand instanceof HTMLButtonElement)
  ) {
    throw new Error("Operator palette did not render");
  }
  return { container, palette, collapse, expand };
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
    expect(html).toContain("operator-palette__toggle--collapse");
    expect(html).toContain("operator-palette__toggle--expand");
    expect(html).toContain('aria-label="Collapse operator palette"');
    expect(html).toContain('aria-label="Expand operator palette"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("operator-palette__toggle-icon--expand");
    expect(html).toContain("operator-palette__toggle-icon--collapse");
  });

  it("resolves the CSS phone default to collapsed and honours reader toggles", () => {
    mockMediaMatches(true);
    const { palette, collapse, expand } = renderPalette();

    expect(palette.className).toBe("operator-palette is-collapsed");
    expect(collapse.getAttribute("aria-label")).toBe("Collapse operator palette");
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(expand.getAttribute("aria-label")).toBe("Expand operator palette");
    expect(expand.getAttribute("aria-expanded")).toBe("false");

    act(() => expand.click());
    expect(palette.className).toBe("operator-palette is-expanded");
    expect(document.activeElement).toBe(collapse);

    act(() => collapse.click());
    expect(palette.className).toBe("operator-palette is-collapsed");
    expect(document.activeElement).toBe(expand);
  });

  it("starts expanded on desktop and keeps explicit collapse and expansion", () => {
    mockMediaMatches(false);
    const { palette, collapse, expand } = renderPalette();

    expect(palette.className).toBe("operator-palette");
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(expand.getAttribute("aria-expanded")).toBe("false");

    act(() => collapse.click());
    expect(palette.className).toBe("operator-palette is-collapsed");
    expect(document.activeElement).toBe(expand);

    act(() => expand.click());
    expect(palette.className).toBe("operator-palette is-expanded");
    expect(document.activeElement).toBe(collapse);
  });
});

const SEARCH_ENTRIES: OperatorCatalogEntry[] = [
  {
    id: "sql_execute",
    label: "SQL Execute",
    category: "Database",
    description: "Run a SQL statement.",
    icon: "",
    kind: "standard",
    builtin: true,
    params: [],
  },
  {
    id: "sftp_sensor",
    label: "SFTP Sensor",
    category: "Sensor",
    description: "Wait for a matching remote file.",
    icon: "",
    kind: "sensor",
    builtin: true,
    params: [],
  },
  {
    id: "bash",
    label: "Bash",
    category: "Command",
    description: "Run a shell command.",
    icon: "",
    kind: "standard",
    builtin: true,
    params: [],
  },
];

function typeInto(input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("OperatorPalette search", () => {
  it("filters groups in real time, shows empty state, and clears the query", () => {
    mockMediaMatches(false);
    const onAdd = vi.fn();
    const { container } = renderPalette({ entries: SEARCH_ENTRIES, onAdd });
    const input = container.querySelector('[data-testid="operator-palette-search"]');
    expect(input instanceof HTMLInputElement).toBe(true);
    if (!(input instanceof HTMLInputElement)) return;

    typeInto(input, "sql");
    expect(container.querySelector('[data-testid="operator-palette-item-sql_execute"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="operator-palette-item-bash"]')).toBeNull();
    expect(container.textContent).not.toContain("Command");

    typeInto(input, "matching remote");
    expect(container.querySelector('[data-testid="operator-palette-item-sftp_sensor"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="operator-palette-item-sql_execute"]')).toBeNull();

    typeInto(input, "nothing-matches");
    expect(container.querySelector('[data-testid="operator-palette-empty"]')?.textContent).toBe(
      "No matching operators",
    );

    const clear = container.querySelector('button[aria-label="Clear operator search"]');
    expect(clear).not.toBeNull();
    act(() => (clear as HTMLButtonElement).click());
    expect(input.value).toBe("");
    expect(container.querySelector('[data-testid="operator-palette-item-bash"]')).not.toBeNull();

    const item = container.querySelector('[data-testid="operator-palette-item-bash"]');
    expect(item?.getAttribute("title")).toBe("Run a shell command.");
    expect(item?.textContent).toContain("Run a shell command.");
    act(() => (item as HTMLButtonElement).click());
    expect(onAdd).toHaveBeenCalledWith("bash");
  });

  it("keeps search usable in read-only mode while items stay disabled", () => {
    mockMediaMatches(false);
    const { container } = renderPalette({ entries: SEARCH_ENTRIES, readOnly: true });
    const input = container.querySelector('[data-testid="operator-palette-search"]');
    expect(input instanceof HTMLInputElement).toBe(true);
    if (!(input instanceof HTMLInputElement)) return;
    expect(input.disabled).toBe(false);

    typeInto(input, "shell");
    const item = container.querySelector('[data-testid="operator-palette-item-bash"]');
    expect(item).not.toBeNull();
    expect((item as HTMLButtonElement).disabled).toBe(true);
    expect(item?.getAttribute("title")).toBe("Run a shell command.");
  });
});
