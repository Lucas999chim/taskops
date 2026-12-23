// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InspectorHeader } from "@/components/operators/OperatorFieldPrimitives";
import { UIProvider } from "@/components/ui/kit";
import { OPERATORS, operatorLabel } from "@/lib/dagDefinition";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import { operatorAccent } from "@/lib/operatorVisuals";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function flowNode(operator: string, id = "n1"): OperatorFlowNode {
  return {
    id,
    type: "operator",
    position: { x: 0, y: 0 },
    data: {
      operator,
      config: {},
      passOutput: false,
      inputs: [],
    },
  } as unknown as OperatorFlowNode;
}

describe("InspectorHeader", () => {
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

  function render(operator: string, accentKind: "standard" | "branch" | "sensor" | null = null) {
    act(() => {
      root.render(
        <UIProvider>
          <InspectorHeader
            node={flowNode(operator)}
            accentKind={accentKind}
            trying={false}
            onOpenGuide={() => {}}
          />
        </UIProvider>,
      );
    });
    return {
      stripe: container.querySelector<HTMLElement>('[data-testid="inspector-header-stripe"]')!,
      name: container.querySelector<HTMLElement>(".inspector-header__name")!,
      title: container.querySelector<HTMLElement>(".inspector-header__title")!,
      actions: container.querySelector<HTMLElement>(".inspector-header__actions")!,
    };
  }

  function expectBackground(element: HTMLElement, color: string) {
    const probe = document.createElement("span");
    probe.style.background = color;
    expect(element.style.background).toBe(probe.style.background);
  }

  it("shows the matching left colour stripe for all 24 built-in operators", () => {
    const all = ["start", ...OPERATORS];
    expect(all).toHaveLength(24);
    for (const operator of all) {
      const { stripe, name } = render(operator);
      expectBackground(stripe, operatorAccent(operator));
      expect(stripe.getAttribute("aria-hidden")).toBe("true");
      expect(name.textContent).toBe(operatorLabel(operator));
      expect(name.getAttribute("title")).toBe(operatorLabel(operator));
    }
  });

  it("uses deterministic fallback colours for custom plugins and matches branch kind", () => {
    const customId = "custom_plugin_with_a_very_long_operator_identifier_0123456789";
    const custom = render(customId);
    expectBackground(custom.stripe, operatorAccent(customId));
    expect(custom.name.textContent).toBe(customId);
    expect(custom.name.getAttribute("title")).toBe(customId);

    const branch = render(customId, "branch");
    const probe = render("python_branch", "branch");
    expect(branch.stripe.style.background).toBe(probe.stripe.style.background);
  });

  it("gives the title container min-w-0 flex-1 and keeps actions shrink-0 for truncation", () => {
    const { title, actions } = render("custom_operator");
    expect(title.className).toContain("min-w-0");
    expect(title.className).toContain("flex-1");
    expect(actions.className).toContain("shrink-0");
  });

  it("renders Test this node as a compact solid primary action for light-theme contrast", () => {
    act(() => {
      root.render(
        <UIProvider>
          <InspectorHeader
            node={flowNode("bash")}
            trying={false}
            onTryRun={() => {}}
          />
        </UIProvider>,
      );
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-try-button"]',
    )!;
    expect(button).not.toBeNull();
    expect(button.textContent).toContain("Test this node");
    expect(button.className).toContain("inspector-header__try");
    expect(button.className).toContain("bg-primary");
    expect(button.className).not.toContain("bg-transparent");
  });
});
