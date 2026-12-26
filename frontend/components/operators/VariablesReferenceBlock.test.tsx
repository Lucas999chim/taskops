// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScopedVariableItem } from "@/lib/placeholderCatalog";
import { VariablesReferenceBlock } from "./VariablesReferenceBlock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/clipboard", () => ({
  copyText: vi.fn(() => Promise.resolve(true)),
}));

import { copyText } from "@/lib/clipboard";

const SAMPLE_VARS: ScopedVariableItem[] = [
  { name: "TASK_VAR", scope: "task", teamId: null, teamName: null, isSecret: false, description: "" },
  {
    name: "TEAM_API_KEY",
    scope: "team",
    teamId: 2,
    teamName: "Analytics",
    isSecret: true,
    description: "API token",
  },
  {
    name: "GLOBAL_ENV",
    scope: "global",
    teamId: null,
    teamName: null,
    isSecret: false,
    description: "Environment",
  },
];

describe("VariablesReferenceBlock", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.mocked(copyText).mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("starts collapsed with count summary and shows SQL copy snippet when expanded", async () => {
    act(() => {
      root.render(
        <VariablesReferenceBlock operator="sql_execute" variables={SAMPLE_VARS} />,
      );
    });

    const block = container.querySelector('[data-testid="inspector-variables-block"]')!;
    expect(block.getAttribute("data-expanded")).toBe("false");
    expect(block.textContent).toContain("3 available");

    const toggle = block.querySelector<HTMLButtonElement>("button.inspector-block__header")!;
    act(() => toggle.click());

    expect(block.getAttribute("data-expanded")).toBe("true");
    expect(
      container.querySelector('[data-testid="inspector-variables-tip"]')?.textContent,
    ).toContain("Use {{ var.KEY }} in SQL");
    expect(container.querySelector('[data-testid="var-ref-scope-TASK_VAR"]')?.textContent).toBe(
      "Task",
    );
    expect(
      container.querySelector('[data-testid="var-ref-scope-TEAM_API_KEY"]')?.textContent,
    ).toBe("Team: Analytics");
    expect(container.querySelector('[data-testid="var-ref-secret-TEAM_API_KEY"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="var-ref-scope-GLOBAL_ENV"]')?.textContent,
    ).toBe("Global");
    expect(container.querySelector('input[aria-label="Filter variables"]')).toBeNull();

    const copyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy {{ var.GLOBAL_ENV }}"]',
    )!;
    await act(async () => {
      copyBtn.click();
    });
    expect(copyText).toHaveBeenCalledWith("{{ var.GLOBAL_ENV }}");
    expect(copyBtn.textContent).toContain("Copied!");
  });

  it("shows taskops.variable primary copy and template secondary copy on Python operators", async () => {
    act(() => {
      root.render(
        <VariablesReferenceBlock operator="python" variables={SAMPLE_VARS} />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")!.click();
    });

    expect(
      container.querySelector('[data-testid="inspector-variables-tip"]')?.textContent,
    ).toContain('taskops.variable("KEY")');

    const pyBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label=\'Copy taskops.variable("TEAM_API_KEY")\']',
    )!;
    const tplBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy {{ var.TEAM_API_KEY }}"]',
    )!;
    expect(pyBtn).not.toBeNull();
    expect(tplBtn).not.toBeNull();
    expect(pyBtn.className).toContain("is-primary");

    await act(async () => {
      pyBtn.click();
    });
    expect(copyText).toHaveBeenCalledWith('taskops.variable("TEAM_API_KEY")');
  });

  it("shows search input when more than 5 variables are available and filters rows", () => {
    const manyVars: ScopedVariableItem[] = Array.from({ length: 6 }, (_, index) => ({
      name: index === 5 ? "SPECIAL_DSN" : `VAR_${index}`,
      scope: index % 2 === 0 ? "global" : "team",
      teamId: index % 2 === 0 ? null : 1,
      teamName: index % 2 === 0 ? null : "Core",
      isSecret: false,
      description: "",
    }));

    act(() => {
      root.render(<VariablesReferenceBlock operator="bash" variables={manyVars} />);
    });
    act(() => {
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")!.click();
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter variables"]',
    )!;
    expect(input).not.toBeNull();

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "special");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll(".var-ref__item")).toHaveLength(1);
    expect(container.textContent).toContain("SPECIAL_DSN");
  });
});
