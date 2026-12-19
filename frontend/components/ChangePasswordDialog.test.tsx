// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChangePasswordDialog } from "@/components/ChangePasswordDialog";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ChangePasswordDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;

  beforeEach(() => {
    apiFetchMock.mockReset();
    onOpenChange = vi.fn<(open: boolean) => void>();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  function render(node: ReactNode) {
    act(() => root.render(node));
  }

  function inputs() {
    return {
      current: document.getElementById("change-password-current") as HTMLInputElement,
      next: document.getElementById("change-password-new") as HTMLInputElement,
      confirm: document.getElementById("change-password-confirm") as HTMLInputElement,
    };
  }

  function fill(current: string, next: string, confirm: string) {
    const fields = inputs();
    act(() => {
      setInputValue(fields.current, current);
      setInputValue(fields.next, next);
      setInputValue(fields.confirm, confirm);
    });
  }

  function submit() {
    const form = document.querySelector("form") as HTMLFormElement;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  }

  it("shows client-side match and length feedback without calling the API", async () => {
    render(
      <UIProvider>
        <ChangePasswordDialog open onOpenChange={onOpenChange} />
      </UIProvider>,
    );
    expect(document.body.textContent).toContain("Change password");

    fill("old-secret", "new-secret", "different-secret");
    submit();
    expect(document.body.textContent).toContain("New passwords do not match.");
    expect(apiFetchMock).not.toHaveBeenCalled();

    fill("old-secret", "short", "short");
    submit();
    expect(document.body.textContent).toContain("New password must be at least 6 characters.");
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it("posts the change, closes and shows the success toast", async () => {
    apiFetchMock.mockResolvedValue(
      new Response(JSON.stringify({ status: "ok", revoked_other_sessions: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    render(
      <UIProvider>
        <ChangePasswordDialog open onOpenChange={onOpenChange} />
      </UIProvider>,
    );

    fill("old-secret", "new-secret", "new-secret");
    await act(async () => {
      submit();
    });

    expect(apiFetchMock).toHaveBeenCalledWith("/auth/change-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ current_password: "old-secret", new_password: "new-secret" }),
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(document.body.textContent).toContain("Password changed");
  });

  it("keeps the dialog open with the server error message", async () => {
    apiFetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: "Current password is incorrect." }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    render(
      <UIProvider>
        <ChangePasswordDialog open onOpenChange={onOpenChange} />
      </UIProvider>,
    );

    fill("wrong-secret", "new-secret", "new-secret");
    await act(async () => {
      submit();
    });

    expect(onOpenChange).not.toHaveBeenCalled();
    const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map(
      (node) => node.textContent,
    );
    expect(alerts).toContain("Current password is incorrect.");
  });
});
