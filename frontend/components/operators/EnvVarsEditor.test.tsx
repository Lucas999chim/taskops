// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  envFromRows,
  EnvVarsEditor,
  validateEnvRows,
} from "@/components/operators/EnvVarsEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("EnvVarsEditor helpers", () => {
  it("serializes rows into Record<string, string> and returns undefined when empty", () => {
    expect(envFromRows([])).toBeUndefined();
    expect(envFromRows([{ id: "1", key: "  ", value: "ignored" }])).toBeUndefined();
    expect(
      envFromRows([
        { id: "1", key: "LOG_LEVEL", value: "debug" },
        { id: "2", key: "API_URL", value: "https://example.com?a=1" },
        { id: "3", key: "LOG_LEVEL", value: "info" },
      ]),
    ).toEqual({
      LOG_LEVEL: "debug",
      API_URL: "https://example.com?a=1",
    });
  });

  it("flags empty, invalid, and duplicate environment variable keys", () => {
    const errors = validateEnvRows([
      { id: "a", key: "", value: "orphan" },
      { id: "b", key: "1INVALID", value: "x" },
      { id: "c", key: "DUP_KEY", value: "1" },
      { id: "d", key: "DUP_KEY", value: "2" },
      { id: "e", key: "GOOD_KEY", value: "{{ var.secret }}" },
    ]);
    expect(errors.a).toMatch(/Key is required/i);
    expect(errors.b).toMatch(/letters, digits, and underscores/i);
    expect(errors.c).toMatch(/Duplicate key "DUP_KEY"/);
    expect(errors.d).toMatch(/Duplicate key "DUP_KEY"/);
    expect(errors.e).toBeUndefined();
  });
});

describe("EnvVarsEditor component", () => {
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

  it("supports adding, editing, deleting, and clearing back to undefined", () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        <EnvVarsEditor value={{ EXISTING: "1" }} onChange={onChange} />,
      );
    });

    expect(container.querySelectorAll('[data-testid^="env-kv-row-"]')).toHaveLength(1);
    const addButton = container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')!;
    act(() => addButton.click());
    expect(container.querySelectorAll('[data-testid^="env-kv-row-"]')).toHaveLength(2);

    const keyInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment key 2"]')!;
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment value 2"]')!;
    act(() => setInputValue(keyInput, "TOKEN"));
    expect(onChange).toHaveBeenLastCalledWith({ EXISTING: "1", TOKEN: "" });

    act(() => setInputValue(valueInput, "{{ var.token }}"));
    expect(onChange).toHaveBeenLastCalledWith({ EXISTING: "1", TOKEN: "{{ var.token }}" });

    const removeFirst = container.querySelector<HTMLButtonElement>('button[aria-label="Remove EXISTING"]')!;
    act(() => removeFirst.click());
    expect(onChange).toHaveBeenLastCalledWith({ TOKEN: "{{ var.token }}" });

    const removeSecond = container.querySelector<HTMLButtonElement>('button[aria-label="Remove TOKEN"]')!;
    act(() => removeSecond.click());
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(container.textContent).toContain("No environment variables configured.");
  });

  it("reports duplicate keys via inline alert and onValidationChange", () => {
    const onChange = vi.fn();
    const onValidationChange = vi.fn();
    act(() => {
      root.render(
        <EnvVarsEditor
          value={{ API_KEY: "one" }}
          onChange={onChange}
          onValidationChange={onValidationChange}
        />,
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')!.click());
    const keyInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment key 2"]')!;
    act(() => setInputValue(keyInput, "API_KEY"));

    expect(onValidationChange).toHaveBeenLastCalledWith(true);
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.textContent).toContain('Duplicate key "API_KEY"');
  });

  it("disables editing controls in readOnly mode", () => {
    act(() => {
      root.render(
        <EnvVarsEditor value={{ MODE: "prod" }} onChange={vi.fn()} readOnly />,
      );
    });
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Environment key 1"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Environment value 1"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Remove MODE"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')?.disabled,
    ).toBe(true);
  });

  it("splits pasted KEY=VALUE lines cleanly when pasted into a key field", () => {
    const onChange = vi.fn();
    act(() => {
      root.render(<EnvVarsEditor value={undefined} onChange={onChange} />);
    });
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')!.click());
    const keyInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment key 1"]')!;

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { getData: (type: string) => string };
    };
    pasteEvent.clipboardData = {
      getData: () => "# comment\nFOO=bar\nQUOTED=a=b\n",
    };
    act(() => {
      keyInput.dispatchEvent(pasteEvent);
    });

    expect(onChange).toHaveBeenLastCalledWith({ FOO: "bar", QUOTED: "a=b" });
    expect(container.querySelectorAll('[data-testid^="env-kv-row-"]')).toHaveLength(2);
  });
});
