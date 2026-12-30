// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OperatorGuideDrawer } from "@/components/OperatorGuideDrawer";
import { FieldHelpTip } from "@/components/operators/OperatorFieldPrimitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function pressEscapeOnActiveElement() {
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("OperatorGuideDrawer Escape priority with FieldHelpTip", () => {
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

  it("closes the pinned FieldHelpTip on window capture first, then the drawer on document capture", () => {
    const onClose = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <OperatorGuideDrawer
            open={open}
            tab="operator"
            onTabChange={() => undefined}
            onClose={() => {
              onClose();
              setOpen(false);
            }}
            operator="bash"
          />
          <FieldHelpTip label="Retry delay" content="Wait seconds." extra="Max 86400s." />
        </>
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    const drawer = document.querySelector<HTMLElement>('[data-testid="operator-guide-drawer"]');
    expect(drawer).not.toBeNull();
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="field-help-trigger"]');
    expect(trigger).not.toBeNull();

    // Pin the field help tip open while the drawer is also open.
    act(() => {
      trigger!.click();
    });
    expect(trigger!.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="operator-guide-drawer"]')).not.toBeNull();

    // The first Escape is handled by FieldHelpTip's window-capture listener,
    // before the drawer's document-capture listener sees the same event.
    const firstEscape = pressEscapeOnActiveElement();
    expect(firstEscape.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(trigger!.getAttribute("aria-expanded")).toBe("false");
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="operator-guide-drawer"]')).not.toBeNull();

    // With the tip closed, the second Escape reaches document capture and
    // closes the drawer.
    const secondEscape = pressEscapeOnActiveElement();
    expect(secondEscape.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="operator-guide-drawer"]')).toBeNull();
  });
});
