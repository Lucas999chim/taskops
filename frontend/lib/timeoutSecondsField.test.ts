// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TimeoutSecondsField } from "@/components/operators/OperatorFieldPrimitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function renderField(value: unknown) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const onChange = vi.fn();
  act(() => {
    root.render(
      createElement(TimeoutSecondsField, {
        value,
        readOnly: false,
        onChange,
      }),
    );
  });
  mounted.push({ root, container });
  return { container, root, onChange };
}

function hint(container: HTMLElement): string {
  const trigger = container.querySelector('[data-testid="field-help-trigger"]');
  if (!(trigger instanceof HTMLButtonElement)) return "";
  act(() => {
    trigger.click();
  });
  const tooltip = document.querySelector('[role="tooltip"]');
  const text = tooltip?.textContent ?? "";
  act(() => {
    trigger.click();
  });
  return text;
}

function input(container: HTMLElement): HTMLInputElement {
  const field = container.querySelector('input[aria-label="Timeout (seconds)"]');
  if (!(field instanceof HTMLInputElement)) throw new Error("Timeout input not rendered");
  return field;
}

function clearButton(container: HTMLElement): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === "Clear",
  );
  if (!(button instanceof HTMLButtonElement)) throw new Error("Clear button not rendered");
  return button;
}

function typeInto(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("Input value setter unavailable");
  act(() => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe("TimeoutSecondsField", () => {
  it("distinguishes an omitted timeout from an explicit no-deadline null", () => {
    const omitted = renderField(undefined);
    expect(input(omitted.container).value).toBe("");
    expect(hint(omitted.container)).toContain("workspace default timeout");
    expect(hint(omitted.container)).not.toContain("Leave empty for no limit");
    expect(clearButton(omitted.container).disabled).toBe(false);

    const explicitNull = renderField(null);
    expect(input(explicitNull.container).value).toBe("");
    expect(hint(explicitNull.container)).toContain("No deadline");
    expect(hint(explicitNull.container)).toContain("overrides the workspace default timeout");
    expect(clearButton(explicitNull.container).disabled).toBe(true);
  });

  it("lets Clear turn an omitted timeout into an explicit null", () => {
    const { container, onChange } = renderField(undefined);
    act(() => clearButton(container).click());
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("shows the override hint after an omitted value becomes explicit null", () => {
    const { container, root, onChange } = renderField(undefined);
    act(() => clearButton(container).click());
    expect(onChange).toHaveBeenCalledWith(null);
    act(() => {
      root.render(
        createElement(TimeoutSecondsField, {
          value: null,
          readOnly: false,
          onChange,
        }),
      );
    });
    expect(hint(container)).toContain("No deadline");
    expect(clearButton(container).disabled).toBe(true);
  });

  it("accepts a number and Clear writes an explicit null", () => {
    const { container, onChange } = renderField(30);
    expect(input(container).value).toBe("30");
    expect(hint(container)).toContain("Maximum 86400 seconds");
    act(() => clearButton(container).click());
    expect(onChange).toHaveBeenCalledWith(null);

    const nullField = renderField(null);
    typeInto(input(nullField.container), "45");
    expect(nullField.onChange).toHaveBeenCalledWith(45);
  });
});
