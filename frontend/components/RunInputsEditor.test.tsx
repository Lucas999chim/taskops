// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InputFieldsTable, VariablesTable } from "@/components/RunInputsEditor";
import type { InputField, TaskVariable } from "@/lib/runInputs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("RunInputsEditor", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("adds, edits, validates, and deletes Run Inputs", () => {
    let fields: InputField[] = [];
    const onChange = vi.fn((next: InputField[]) => {
      fields = next;
      act(() => {
        root.render(
          <InputFieldsTable fields={fields} onChange={onChange} />,
        );
      });
    });

    act(() => {
      root.render(
        <InputFieldsTable fields={fields} onChange={onChange} />,
      );
    });

    expect(container.textContent).not.toContain("Inputs\n");
    expect(container.textContent).toContain("No inputs");

    const addButton = container.querySelector<HTMLButtonElement>('[data-testid="start-input-add"]')!;
    act(() => addButton.click());
    expect(container.querySelectorAll('[data-testid^="start-input-card-"]')).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Name is required");

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    act(() => setInputValue(nameInput, "target_env"));
    expect(fields).toEqual([
      { name: "target_env", type: "string", required: false, sensitive: false },
    ]);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const defaultInput = container.querySelector<HTMLInputElement>('input[aria-label="Default"]')!;
    act(() => setInputValue(defaultInput, "staging"));
    expect(fields[0].default).toBe("staging");

    const requiredSwitch = container.querySelector<HTMLButtonElement>('button[aria-label="Required"]')!;
    act(() => requiredSwitch.click());
    expect(fields[0].required).toBe(true);

    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete input target_env"]',
    )!;
    act(() => deleteButton.click());
    expect(fields).toEqual([]);
    expect(container.textContent).toContain("No inputs");
  });

  it("renders select options and clears default when sensitive is toggled on", () => {
    let fields: InputField[] = [
      {
        name: "mode",
        type: "select",
        options: ["fast", "safe"],
        default: "fast",
        required: false,
        sensitive: false,
      },
    ];
    const onChange = vi.fn((next: InputField[]) => {
      fields = next;
    });

    act(() => {
      root.render(
        <InputFieldsTable fields={fields} onChange={onChange} />,
      );
    });

    const optionsInput = container.querySelector<HTMLInputElement>('input[aria-label="Options"]')!;
    expect(optionsInput.value).toBe("fast, safe");

    const sensitiveSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Sensitive"]',
    )!;
    act(() => sensitiveSwitch.click());
    expect(fields[0].sensitive).toBe(true);
    expect(fields[0].default).toBeUndefined();
  });

  it("preserves commas while typing select options and normalizes on blur", () => {
    let fields: InputField[] = [
      {
        name: "mode",
        type: "select",
        options: [],
        required: false,
        sensitive: false,
      },
    ];
    const onChange = vi.fn((next: InputField[]) => {
      fields = next;
      act(() => {
        root.render(<InputFieldsTable fields={fields} onChange={onChange} />);
      });
    });

    act(() => {
      root.render(<InputFieldsTable fields={fields} onChange={onChange} />);
    });

    const optionsInput = container.querySelector<HTMLInputElement>('input[aria-label="Options"]')!;
    for (const step of ["alpha", "alpha,", "alpha, ", "alpha, beta", "alpha, beta, gamma"]) {
      act(() => setInputValue(optionsInput, step));
      expect(optionsInput.value).toBe(step);
    }
    expect(fields[0].options).toEqual(["alpha", "beta", "gamma"]);

    // Trailing comma stays visible while typing and cleans up on blur.
    act(() => setInputValue(optionsInput, "alpha, beta, "));
    expect(optionsInput.value).toBe("alpha, beta, ");
    act(() => {
      optionsInput.dispatchEvent(new FocusEvent("blur"));
      optionsInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(optionsInput.value).toBe("alpha, beta");
    expect(fields[0].options).toEqual(["alpha", "beta"]);
  });

  it("locks all controls in readOnly mode for inputs and variables", () => {
    act(() => {
      root.render(
        <div>
          <InputFieldsTable
            fields={[{ name: "env", type: "string", required: false, sensitive: false }]}
            onChange={vi.fn()}
            readOnly
          />
          <VariablesTable
            variables={[{ name: "API_HOST", value: "example.com" }]}
            onChange={vi.fn()}
            readOnly
          />
        </div>,
      );
    });

    for (const input of container.querySelectorAll("input")) {
      expect(input.disabled).toBe(true);
    }
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="start-input-add"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="start-variable-add"]')?.disabled,
    ).toBe(true);
  });

  it("adds, edits, validates duplicate names, and deletes Task Variables", () => {
    let variables: TaskVariable[] = [{ name: "TEAM", value: "core" }];
    const onChange = vi.fn((next: TaskVariable[]) => {
      variables = next;
      act(() => {
        root.render(
          <VariablesTable variables={variables} onChange={onChange} />,
        );
      });
    });

    act(() => {
      root.render(
        <VariablesTable variables={variables} onChange={onChange} />,
      );
    });

    expect(container.querySelectorAll('[data-testid^="start-variable-row-"]')).toHaveLength(1);
    const addButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="start-variable-add"]',
    )!;
    act(() => addButton.click());
    expect(container.querySelectorAll('[data-testid^="start-variable-row-"]')).toHaveLength(2);

    const row1 = container.querySelector('[data-testid="start-variable-row-1"]')!;
    const nameInput = row1.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    const valueInput = row1.querySelector<HTMLInputElement>('input[aria-label="Value"]')!;
    act(() => setInputValue(nameInput, "TEAM"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("already used");

    act(() => setInputValue(nameInput, "REGION"));
    act(() => setInputValue(valueInput, "ap-east-1"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(variables).toEqual([
      { name: "TEAM", value: "core" },
      { name: "REGION", value: "ap-east-1" },
    ]);

    const deleteButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete variable TEAM"]',
    )!;
    act(() => deleteButton.click());
    expect(variables).toEqual([{ name: "REGION", value: "ap-east-1" }]);
  });
});
