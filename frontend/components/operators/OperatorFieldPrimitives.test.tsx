// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  Block,
  Field,
  FieldGrid,
  FieldHelpTip,
  InlineToggleField,
  InspectorHeader,
  computeHelpTipPosition,
} from "@/components/operators/OperatorFieldPrimitives";
import { InspectorValidationProvider } from "@/components/operators/NodeValidationContext";
import { Button, Input, UIProvider } from "@/components/ui/kit";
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

  it("shows the matching left colour stripe for all 23 built-in operators plus start", () => {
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

    // User manually collapses it; error dot appears on the collapsed header without polluting accessible name.
    act(() => {
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")?.click();
    });
    const collapsedHeader = container.querySelector<HTMLButtonElement>("button.inspector-block__header")!;
    const dot = container.querySelector('[data-testid="inspector-block-error-dot"]')!;
    expect(dot).not.toBeNull();
    expect(dot.getAttribute("aria-hidden")).toBe("true");
    expect(collapsedHeader.textContent?.trim()).toBe("Run limits");
    const descId = collapsedHeader.getAttribute("aria-describedby")!;
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId)?.textContent).toBe("Section has validation errors");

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

  it("shows a concise right-aligned summary only when collapsed", () => {
    act(() => {
      root.render(
        <Block title="Completion & Conflict" summary="Wait · 15s" defaultOpen={false}>
          <div>Body</div>
        </Block>,
      );
    });
    const summary = container.querySelector('[data-testid="inspector-block-summary"]');
    expect(summary).not.toBeNull();
    expect(summary?.textContent).toBe("Wait · 15s");
    expect(summary?.getAttribute("title")).toBe("Wait · 15s");

    act(() => {
      container.querySelector<HTMLButtonElement>("button.inspector-block__header")?.click();
    });
    expect(container.querySelector('[data-testid="inspector-block-summary"]')).toBeNull();
  });
});

describe("Option A primitives (Field, FieldHelpTip, InlineToggleField, FieldGrid)", () => {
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

  it("uses a div wrapper on Field so composite controls and buttons never sit inside a <label>", () => {
    act(() => {
      root.render(
        <Field
          label="Inputs"
          fieldName="inputs"
          hint="Optional JSON object."
          headerActions={<Button size="small">Raw JSON</Button>}
        >
          <div data-testid="composite">
            <Input aria-label="Primary input" />
            <Button size="small">Refresh</Button>
          </div>
        </Field>,
      );
    });
    const field = container.querySelector('[data-field="inputs"]')!;
    expect(field.tagName).toBe("DIV");
    expect(field.closest("label")).toBeNull();
    // Clicking the composite button or help button must not be wrapped by a label element.
    const refreshBtn = Array.from(field.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Refresh",
    )!;
    expect(refreshBtn.closest("label")).toBeNull();
    const rawBtn = Array.from(field.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Raw JSON",
    )!;
    expect(rawBtn.closest("label")).toBeNull();
    // Hint text stays out of static inline DOM until the help trigger is activated.
    expect(field.textContent).not.toContain("Optional JSON object.");
  });

  it("associates direct Input child with <label htmlFor> and keeps FieldHelpTip outside <label>", () => {
    act(() => {
      root.render(
        <Field label="Target table" fieldName="target_table" hint="Schema and table name." required>
          <Input />
        </Field>,
      );
    });
    const labelEl = container.querySelector("label.inspector-label")!;
    const inputEl = container.querySelector("input")!;
    expect(labelEl).not.toBeNull();
    expect(labelEl.getAttribute("for")).toBe(inputEl.id);
    const helpBtn = container.querySelector<HTMLButtonElement>('[data-testid="field-help-trigger"]')!;
    expect(helpBtn.closest("label")).toBeNull();
    expect(helpBtn.getAttribute("aria-label")).toBe("Help for Target table");
  });

  it("opens FieldHelpTip on hover/focus/click with a 120ms close bridge and closes on Escape without propagating to document", () => {
    vi.useFakeTimers();
    try {
      act(() => {
        root.render(
          <FieldHelpTip label="Retry delay" content="Wait seconds." extra="Max 86400s." />,
        );
      });
      const trigger = container.querySelector<HTMLButtonElement>('[data-testid="field-help-trigger"]')!;
      expect(trigger.getAttribute("aria-label")).toBe("Help for Retry delay");
      expect(document.querySelector('[role="tooltip"]')).toBeNull();

      // Hover opens and stays open briefly across the 6px hover bridge.
      act(() => {
        trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Wait seconds.");
      act(() => {
        trigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      });
      act(() => {
        vi.advanceTimersByTime(60);
      });
      const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]');
      expect(tooltip).not.toBeNull();

      // Entering tooltip before delay cancels close.
      act(() => {
        tooltip!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        vi.advanceTimersByTime(200);
      });
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();

      // Leaving tooltip closes after 120ms delay.
      act(() => {
        tooltip!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        vi.advanceTimersByTime(125);
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();

      // Click pins open, Escape closes and stops propagation before React Flow / Guide drawer.
      act(() => trigger.click());
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Max 86400s.");

      let docReceivedEscape = false;
      const docListener = () => {
        docReceivedEscape = true;
      };
      document.addEventListener("keydown", docListener);
      try {
        act(() => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
      } finally {
        document.removeEventListener("keydown", docListener);
      }
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(docReceivedEscape).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clamps FieldHelpTip within viewport bounds so it never clips off the right edge", () => {
    const pos = computeHelpTipPosition(
      { left: 1245, right: 1261, top: 12, bottom: 28, width: 16 },
      { width: 260, height: 80 },
      1280,
      800,
    );
    expect(pos.left).toBe(1280 - 260 - 8);
    expect(pos.left + 260).toBeLessThanOrEqual(1272);
    expect(pos.placement).toBe("bottom");
    expect(pos.top).toBeGreaterThanOrEqual(28);
  });

  it("renders InlineToggleField as a single-row switch linked to its label with tooltip help", () => {
    let checked = false;
    const renderToggle = () => {
      act(() => {
        root.render(
          <FieldGrid>
            <InlineToggleField
              label="Autocommit"
              fieldName="autocommit"
              checked={checked}
              hint="Commit each statement immediately."
              onChange={(next) => {
                checked = next;
                renderToggle();
              }}
            />
          </FieldGrid>,
        );
      });
    };
    renderToggle();
    const row = container.querySelector('[data-field="autocommit"]')!;
    expect(row.className).toContain("inspector-toggle-row");
    const labelEl = row.querySelector("label")!;
    const sw = row.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(labelEl.getAttribute("for")).toBe(sw.id);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(row.textContent).not.toContain("Commit each statement immediately.");

    act(() => sw.click());
    expect(checked).toBe(true);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });
});
