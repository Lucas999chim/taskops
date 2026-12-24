// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  Block,
  InspectorHeader,
} from "@/components/operators/OperatorFieldPrimitives";
import { InspectorValidationProvider } from "@/components/operators/NodeValidationContext";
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

describe("Block collapsible sections", () => {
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

  it("toggles open/closed state with aria-expanded and aria-controls", () => {
    act(() => {
      root.render(
        <Block title="Environment" defaultOpen={false}>
          <div data-testid="env-body">Body content</div>
        </Block>,
      );
    });
    const section = container.querySelector<HTMLElement>("section.inspector-block")!;
    const button = container.querySelector<HTMLButtonElement>("button.inspector-block__header")!;
    expect(section.getAttribute("data-expanded")).toBe("false");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="env-body"]')).toBeNull();

    act(() => button.click());
    expect(section.getAttribute("data-expanded")).toBe("true");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const panelId = button.getAttribute("aria-controls")!;
    expect(document.getElementById(panelId)?.textContent).toContain("Body content");

    act(() => button.click());
    expect(section.getAttribute("data-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="env-body"]')).toBeNull();
  });

  it("shows an error dot when collapsed with an error and auto-expands on focusField", () => {
    const issues = [
      {
        nodeId: "n1",
        field: "timeout_seconds",
        message: "Bad timeout",
        tab: "advanced" as const,
      },
    ];
    act(() => {
      root.render(
        <InspectorValidationProvider
          issues={issues}
          triggered
          readOnly={false}
          config={{}}
          focusField={null}
        >
          <Block
            title="Run limits"
            defaultOpen={false}
            fieldNames={["timeout_seconds"]}
          >
            <div data-field="timeout_seconds">Timeout input</div>
          </Block>
        </InspectorValidationProvider>,
      );
    });
    // Auto-expands on initial error.
    expect(
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")?.getAttribute("aria-expanded"),
    ).toBe("true");

    // User manually collapses it; error dot appears on the collapsed header.
    act(() => {
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")?.click();
    });
    expect(container.querySelector('[data-testid="inspector-block-error-dot"]')).not.toBeNull();

    // focusField targeting timeout_seconds auto-expands the section again.
    act(() => {
      root.render(
        <InspectorValidationProvider
          issues={issues}
          triggered
          readOnly={false}
          config={{}}
          focusField={{ field: "timeout_seconds", token: 1 }}
        >
          <Block
            title="Run limits"
            defaultOpen={false}
            fieldNames={["timeout_seconds"]}
          >
            <div data-field="timeout_seconds">Timeout input</div>
          </Block>
        </InspectorValidationProvider>,
      );
    });
    expect(
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(container.querySelector('[data-field="timeout_seconds"]')).not.toBeNull();
  });
});
