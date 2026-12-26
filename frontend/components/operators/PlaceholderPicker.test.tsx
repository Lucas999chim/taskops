// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Input, UIProvider } from "@/components/ui/kit";
import { Field } from "@/components/operators/OperatorFieldPrimitives";
import {
  PlaceholderPicker,
  TemplateFieldProvider,
  computePlaceholderPopoverPosition,
  filterPlaceholderGroups,
  insertIntoEditableTarget,
  snapshotEditableTarget,
} from "@/components/operators/PlaceholderPicker";
import { buildPlaceholderCatalog } from "@/lib/placeholderCatalog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeCatalog(operator = "sql_export") {
  return buildPlaceholderCatalog({
    nodeId: "target",
    nodes: [
      {
        id: "start",
        data: {
          operator: "start",
          inputs: [{ name: "region", type: "string" }],
        },
      },
      { id: "exp_1", data: { operator: "sql_export", displayName: "Export CSV" } },
      { id: "target", data: { operator } },
    ],
    edges: [{ source: "exp_1", target: "target" }],
    variables: [{ name: "ENV_NAME", description: "Target runtime environment" }],
    centralizedVariables: [
      { key: "DB_TOKEN", team_id: 2, team_name: "Data", is_secret: true, description: "Prod token" },
    ],
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("PlaceholderPicker & Field {x} trigger", () => {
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

  it("shows {x} only on templateable fields and hides it in readOnly mode", () => {
    const catalog = makeCatalog();
    const renderForm = (readOnly: boolean) => {
      act(() => {
        root.render(
          <UIProvider>
            <TemplateFieldProvider catalog={catalog} operator="sql_export" readOnly={readOnly}>
              <Field label="Filename" fieldName="filename" templateable>
                <Input aria-label="Filename" />
              </Field>
              <Field label="Format" fieldName="format">
                <Input aria-label="Format" />
              </Field>
            </TemplateFieldProvider>
          </UIProvider>,
        );
      });
    };

    renderForm(false);
    const filenameField = container.querySelector('[data-field="filename"]')!;
    const formatField = container.querySelector('[data-field="format"]')!;
    expect(filenameField.querySelector('[data-testid="placeholder-picker-trigger"]')?.textContent).toBe("{x}");
    expect(formatField.querySelector('[data-testid="placeholder-picker-trigger"]')).toBeNull();

    renderForm(true);
    expect(container.querySelector('[data-testid="placeholder-picker-trigger"]')).toBeNull();
  });

  it("renders all 4 groups, filters via search, shows Secret tag, and closes on Escape without bubbling", () => {
    const catalog = makeCatalog();
    act(() => {
      root.render(
        <UIProvider>
          <TemplateFieldProvider catalog={catalog} operator="sql_export" readOnly={false}>
            <Field label="Filename" fieldName="filename" templateable>
              <Input aria-label="Filename" />
            </Field>
          </TemplateFieldProvider>
        </UIProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="placeholder-picker-trigger"]')!;
    act(() => trigger.click());

    const popover = document.querySelector<HTMLElement>('[data-testid="placeholder-picker-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-macros"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-inputs"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-variables"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-xcom"]')).not.toBeNull();
    expect(popover.textContent).toContain("DB_TOKEN");
    expect(popover.textContent).toContain("Secret");
    expect(popover.textContent).toContain("Target runtime environment");
    expect(popover.textContent).toContain("output_path");
    expect(popover.textContent).toContain("sheets");

    const search = popover.querySelector<HTMLInputElement>('[data-testid="placeholder-picker-search"]')!;
    act(() => setInputValue(search, "ds_nodash"));
    expect(popover.querySelector('[data-testid="placeholder-group-macros"]')).not.toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-inputs"]')).toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-variables"]')).toBeNull();
    expect(popover.querySelector('[data-testid="placeholder-group-xcom"]')).toBeNull();

    act(() => setInputValue(search, "no_such_item_xyz"));
    expect(popover.textContent).toContain("No matching placeholders.");

    let docReceivedEscape = false;
    const listener = () => {
      docReceivedEscape = true;
    };
    document.addEventListener("keydown", listener);
    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
    } finally {
      document.removeEventListener("keydown", listener);
    }
    expect(document.querySelector('[data-testid="placeholder-picker-popover"]')).toBeNull();
    expect(docReceivedEscape).toBe(false);
  });

  it("inserts at exact cursor midpoint inside controlled Input and TextArea", () => {
    const catalog = makeCatalog();
    function Harness() {
      const [filename, setFilename] = useState("orders_.csv");
      const [body, setBody] = useState("Hello world!");
      return (
        <UIProvider>
          <TemplateFieldProvider catalog={catalog} operator="send_email" readOnly={false}>
            <Field label="Filename" fieldName="filename" templateable>
              <Input
                aria-label="Filename"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
              />
            </Field>
            <Field label="Body" fieldName="body" templateable>
              <Input.TextArea
                aria-label="Body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </Field>
            <output data-testid="out-filename">{filename}</output>
            <output data-testid="out-body">{body}</output>
          </TemplateFieldProvider>
        </UIProvider>
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    // Input midpoint insertion: "orders_|.csv" -> "orders_{{ ds_nodash }}.csv"
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Filename"]')!;
    act(() => {
      input.focus();
      input.setSelectionRange(7, 7);
    });
    const inputTrigger = container.querySelector<HTMLButtonElement>(
      '[data-field="filename"] [data-testid="placeholder-picker-trigger"]',
    )!;
    act(() => {
      inputTrigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      inputTrigger.click();
    });
    const macroBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="placeholder-group-macros"] button'),
    ).find((btn) => btn.textContent?.includes("{{ ds_nodash }}"))!;
    act(() => macroBtn.click());

    expect(container.querySelector('[data-testid="out-filename"]')?.textContent).toBe(
      "orders_{{ ds_nodash }}.csv",
    );
    expect(input.selectionStart).toBe(7 + "{{ ds_nodash }}".length);

    // TextArea midpoint insertion: "Hello |world!" -> "Hello {{ input.region }}world!"
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Body"]')!;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(6, 6);
    });
    const bodyTrigger = container.querySelector<HTMLButtonElement>(
      '[data-field="body"] [data-testid="placeholder-picker-trigger"]',
    )!;
    act(() => {
      bodyTrigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      bodyTrigger.click();
    });
    const inputItemBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="placeholder-group-inputs"] button',
    )!;
    act(() => inputItemBtn.click());

    expect(container.querySelector('[data-testid="out-body"]')?.textContent).toBe(
      "Hello {{ input.region }}world!",
    );
  });

  it("offers taskops.variable()/taskops.xcom() and {{ ... }} in Python code mode", () => {
    const catalog = makeCatalog("python");
    const inserted: string[] = [];
    act(() => {
      root.render(
        <PlaceholderPicker
          label="Code"
          catalog={catalog}
          operator="python"
          sourceCode
          onInsert={(expr) => inserted.push(expr)}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="placeholder-picker-trigger"]')!;
    act(() => trigger.click());
    const popover = document.querySelector<HTMLElement>('[data-testid="placeholder-picker-popover"]')!;
    expect(popover.querySelector('[data-testid="placeholder-picker-python-tip"]')).not.toBeNull();
    expect(popover.textContent).toContain('taskops.variable("DB_TOKEN")');
    expect(popover.textContent).toContain('taskops.xcom("exp_1", "output_path")');

    const pyVarBtn = Array.from(popover.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes('taskops.variable("DB_TOKEN")'),
    )!;
    act(() => pyVarBtn.click());
    expect(inserted).toEqual(['taskops.variable("DB_TOKEN")']);

    act(() => trigger.click());
    const tplAltBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Insert {{ xcom.exp_1.output_path }}"]',
    )!;
    act(() => tplAltBtn.click());
    expect(inserted).toEqual([
      'taskops.variable("DB_TOKEN")',
      "{{ xcom.exp_1.output_path }}",
    ]);
  });

  it("inserts cleanly into contentEditable elements at the active caret", () => {
    const div = document.createElement("div");
    div.contentEditable = "true";
    const textNode = document.createTextNode("Hi !");
    div.appendChild(textNode);
    container.appendChild(div);
    let inputEvents = 0;
    div.addEventListener("input", () => {
      inputEvents += 1;
    });

    const range = document.createRange();
    range.setStart(textNode, 3);
    range.setEnd(textNode, 3);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const saved = snapshotEditableTarget(div);

    const ok = insertIntoEditableTarget(saved, container, "{{ ds }}");
    expect(ok).toBe(true);
    expect(div.textContent).toBe("Hi {{ ds }}!");
    expect(inputEvents).toBe(1);
  });

  it("clamps popover inside viewport bounds when opened near bottom-right corner", () => {
    const pos = computePlaceholderPopoverPosition(
      { left: 1240, right: 1268, top: 750, bottom: 766, width: 28 },
      { width: 316, height: 340 },
      1280,
      800,
    );
    expect(pos.left).toBeGreaterThanOrEqual(8);
    expect(pos.left + 316).toBeLessThanOrEqual(1272);
    expect(pos.placement).toBe("top");
    expect(pos.top).toBeGreaterThanOrEqual(8);
  });

  it("filters xcom nodes by key description and hides non-matching groups", () => {
    const catalog = makeCatalog("sql_export");
    const result = filterPlaceholderGroups(catalog, "byte_size", false);
    expect(result.macros).toHaveLength(0);
    expect(result.inputs).toHaveLength(0);
    expect(result.variables).toHaveLength(0);
    expect(result.xcom).toHaveLength(1);
    expect(result.xcom[0]?.keys.map((k) => k.key)).toEqual(["byte_size"]);
  });
});
