// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  RowActionsMenu,
  Table,
  UIProvider,
  type RowActionItem,
  type TableColumnsType,
} from "@/components/ui/kit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function openMenu(trigger: HTMLButtonElement) {
  act(() => {
    trigger.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }),
    );
  });
}

function menuItems(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}

describe("RowActionsMenu", () => {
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

  it("hides the trigger when a row has no available actions", () => {
    act(() => {
      root.render(<RowActionsMenu label="Actions for nobody" items={[]} />);
    });
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("renders an accessible overflow trigger and orders destructive items last", () => {
    const items: RowActionItem[] = [
      { key: "edit", label: "Edit", onSelect: vi.fn() },
      { key: "delete", label: "Delete", danger: true, onSelect: vi.fn() },
      { key: "rename", label: "Rename", disabled: true, onSelect: vi.fn() },
    ];
    act(() => {
      root.render(<RowActionsMenu label="Actions for Alice" items={items} />);
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions for Alice"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger?.querySelector("svg")).not.toBeNull();

    openMenu(trigger!);
    const rendered = menuItems();
    expect(rendered.map((item) => item.textContent)).toEqual(["Edit", "Rename", "Delete"]);
    expect(rendered[1]?.getAttribute("aria-disabled")).toBe("true");

    const destructive = rendered[2]!;
    expect(destructive.getAttribute("data-variant")).toBe("destructive");
    expect(destructive.className).toContain("text-destructive");
    const separator = document.body.querySelector('[data-slot="row-actions-separator"]');
    expect(separator).not.toBeNull();
    expect(
      separator!.compareDocumentPosition(destructive) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("runs a plain action after the menu closes", async () => {
    const onSelect = vi.fn();
    act(() => {
      root.render(
        <RowActionsMenu
          label="Actions for Alice"
          items={[{ key: "edit", label: "Edit", onSelect }]}
        />,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions for Alice"]',
    )!;
    openMenu(trigger);
    expect(menuItems().map((item) => item.textContent)).toEqual(["Edit"]);
    act(() => menuItems()[0]!.click());
    await flush();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("asks for confirmation in a controlled modal before running a destructive action", async () => {
    const onDelete = vi.fn();
    act(() => {
      root.render(
        <UIProvider>
          <RowActionsMenu
            label="Actions for Alice"
            items={[
              {
                key: "delete",
                label: "Delete",
                danger: true,
                confirm: {
                  title: "Delete Alice?",
                  description: "This cannot be undone.",
                  okText: "Delete",
                  cancelText: "Cancel",
                },
                onSelect: onDelete,
              },
            ]}
          />
        </UIProvider>,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions for Alice"]',
    )!;
    openMenu(trigger);
    act(() => menuItems()[0]!.click());
    await flush();

    // The menu item is now gone, but the controlled confirmation remains.
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Delete Alice?");
    expect(dialog?.textContent).toContain("This cannot be undone.");
    expect(onDelete).not.toHaveBeenCalled();

    const cancel = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent === "Cancel",
    )!;
    act(() => cancel.click());
    await flush();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();

    openMenu(trigger);
    act(() => menuItems()[0]!.click());
    await flush();
    const confirmDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const confirm = Array.from(confirmDialog.querySelectorAll("button")).find(
      (button) => button.textContent === "Delete",
    )!;
    act(() => confirm.click());
    await flush();
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("renders kit Table headers without uppercase styling", () => {
    type Row = { id: number; name: string };
    const columns: TableColumnsType<Row> = [
      { title: "First login", dataIndex: "name" },
      { title: "Actions", key: "actions", align: "right", width: 72 },
    ];
    act(() => {
      root.render(
        <Table<Row>
          columns={columns}
          dataSource={[{ id: 1, name: "Alice" }]}
          rowKey="id"
        />,
      );
    });
    const headers = Array.from(container.querySelectorAll("th"));
    expect(headers.map((header) => header.textContent)).toEqual(["First login", "Actions"]);
    for (const header of headers) {
      expect(header.className).not.toContain("uppercase");
    }
  });
});
