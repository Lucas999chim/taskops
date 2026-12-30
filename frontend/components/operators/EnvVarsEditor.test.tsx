// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  envDraftRowsDirty,
  envFromRows,
  EnvVarsEditor,
  firstEnvRowError,
  validateEnvRows,
  type EnvRow,
} from "@/components/operators/EnvVarsEditor";
import { envDefinitionError, parseEnvText } from "@/lib/dagDefinition";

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

  it("parses pasted lines into entries and keeps duplicate keys in order", () => {
    expect(parseEnvText("# comment\nDUP=1\nDUP=2\n\nFOO=a=b=c\r\n=BROKEN\nNO_EQUALS")).toEqual([
      ["DUP", "1"],
      ["DUP", "2"],
      ["FOO", "a=b=c"],
    ]);
  });

  it("marks orphan, duplicate, and invalid draft rows as dirty but ignores blank rows", () => {
    expect(envDraftRowsDirty([], undefined)).toBe(false);
    expect(envDraftRowsDirty([{ id: "blank", key: "", value: "" }], undefined)).toBe(false);
    expect(envDraftRowsDirty([{ id: "ok", key: "A", value: "1" }], { A: "1" })).toBe(false);
    expect(envDraftRowsDirty([{ id: "orphan", key: "", value: "keep-me" }], undefined)).toBe(true);
    expect(
      envDraftRowsDirty(
        [
          { id: "one", key: "DUP", value: "1" },
          { id: "two", key: "DUP", value: "2" },
        ],
        { DUP: "1" },
      ),
    ).toBe(true);
  });

  it("returns the first row validation error in order and ignores blank rows", () => {
    expect(firstEnvRowError([])).toBeNull();
    expect(firstEnvRowError([{ id: "blank", key: "", value: "" }])).toBeNull();
    expect(firstEnvRowError([{ id: "ok", key: "GOOD", value: "1" }])).toBeNull();
    expect(
      firstEnvRowError([
        { id: "ok", key: "GOOD", value: "1" },
        { id: "orphan", key: "", value: "keep-me" },
        { id: "bad", key: "1BAD", value: "x" },
      ]),
    ).toBe("Key is required.");
    expect(
      firstEnvRowError([
        { id: "d1", key: "DUP_KEY", value: "v1" },
        { id: "d2", key: "DUP_KEY", value: "v2" },
      ]),
    ).toBe('Duplicate key "DUP_KEY".');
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
    expect(onChange).not.toHaveBeenCalled();
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.textContent).toContain('Duplicate key "API_KEY"');
    expect(
      container
        .querySelector<HTMLInputElement>('input[aria-label="Environment key 1"]')
        ?.getAttribute("data-focus-target"),
    ).toBe("true");

    // Resolving the duplicate key emits the preserved values without dropping either entry.
    act(() => setInputValue(keyInput, "API_KEY_2"));
    expect(onValidationChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenLastCalledWith({ API_KEY: "one", API_KEY_2: "" });
  });

  it("marks the offending orphan row as the focus target and ignores fully blank rows", () => {
    const onValidationChange = vi.fn();
    act(() => {
      root.render(
        <EnvVarsEditor
          value={{ OK: "1" }}
          onChange={vi.fn()}
          onValidationChange={onValidationChange}
        />,
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')!.click());
    expect(onValidationChange).toHaveBeenLastCalledWith(false);

    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment value 2"]')!;
    act(() => setInputValue(valueInput, "keep-me"));
    expect(onValidationChange).toHaveBeenLastCalledWith(true);
    expect(
      container
        .querySelector<HTMLInputElement>('input[aria-label="Environment key 2"]')
        ?.getAttribute("data-focus-target"),
    ).toBe("true");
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

  it("keeps both rows and blocks onChange when pasting duplicate keys across lines", () => {
    const onChange = vi.fn();
    act(() => {
      root.render(<EnvVarsEditor value={undefined} onChange={onChange} />);
    });
    const addButton = container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')!;
    act(() => addButton.click());
    const keyInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment key 1"]')!;

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { getData: (type: string) => string };
    };
    pasteEvent.clipboardData = {
      getData: () => "DUP=1\nDUP=2\n",
    };
    act(() => {
      keyInput.dispatchEvent(pasteEvent);
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[data-testid^="env-kv-row-"]')).toHaveLength(2);
    expect(
      container
        .querySelector<HTMLInputElement>('input[aria-label="Environment value 1"]')
        ?.value,
    ).toBe("1");
    expect(
      container
        .querySelector<HTMLInputElement>('input[aria-label="Environment value 2"]')
        ?.value,
    ).toBe("2");
    const alerts = Array.from(container.querySelectorAll('[role="alert"]')).map(
      (element) => element.textContent,
    );
    expect(alerts).toEqual(['Duplicate key "DUP".', 'Duplicate key "DUP".']);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Environment key 1"]')
        ?.getAttribute("data-focus-target"),
    ).toBe("true");
  });

  it("preserves orphan draft rows when controlled rows survive unmount/remount", () => {
    let draftRows: EnvRow[] = [];
    const onChange = vi.fn();
    const onRowsChange = vi.fn((next: EnvRow[]) => {
      draftRows = next;
      act(() => {
        root.render(
          <EnvVarsEditor
            value={undefined}
            rows={draftRows}
            onRowsChange={onRowsChange}
            onChange={onChange}
          />,
        );
      });
    });

    act(() => {
      root.render(
        <EnvVarsEditor
          value={undefined}
          rows={draftRows}
          onRowsChange={onRowsChange}
          onChange={onChange}
        />,
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="env-kv-add"]')!.click());
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="Environment value 1"]')!;
    act(() => setInputValue(valueInput, "orphan_value"));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Key is required.");

    // Simulate switching away and back (remount with preserved parent draftRows).
    act(() => root.unmount());
    root = createRoot(container);
    act(() => {
      root.render(
        <EnvVarsEditor
          value={undefined}
          rows={draftRows}
          onRowsChange={onRowsChange}
          onChange={onChange}
        />,
      );
    });
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Environment value 1"]')?.value,
    ).toBe("orphan_value");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Key is required.");
  });

  it("rejects invalid env keys via envDefinitionError", () => {
    const err = envDefinitionError({
      nodes: [
        {
          id: "n1",
          operator: "bash",
          display_name: "Run",
          config: { command: "echo hi", env: { "1BAD": "x" } },
          pass_output_to_downstream: false,
          inputs: [],
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
      variables: [],
    });
    expect(err).toContain("1BAD");
  });
});
