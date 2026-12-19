// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/AppShell";
import { UIProvider } from "@/components/ui/kit";

const session = vi.hoisted(() => ({
  me: null as null | { username: string; role: string; auth_source: string },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...props
  }: {
    children?: ReactNode;
    href: string;
    [key: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/SessionGate", () => ({
  useSession: () => ({ me: session.me, ready: true }),
}));

vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({
    theme: "light",
    resolvedTheme: "light",
    mounted: true,
    setTheme: vi.fn(),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AppShell change-password entry", () => {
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
    session.me = null;
  });

  function render() {
    act(() =>
      root.render(
        <UIProvider>
          <AppShell>
            <div>content</div>
          </AppShell>
        </UIProvider>,
      ),
    );
  }

  function changePasswordButtons() {
    return Array.from(document.querySelectorAll("button")).filter(
      (button) => button.getAttribute("aria-label") === "Change password",
    );
  }

  it("shows Change password for local accounts and opens the dialog", () => {
    session.me = { username: "dev", role: "user", auth_source: "local" };
    render();
    const buttons = changePasswordButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("Change password");

    act(() => buttons[0].click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Change password");
    expect(document.getElementById("change-password-current")).not.toBeNull();
    expect(document.getElementById("change-password-new")).not.toBeNull();
    expect(document.getElementById("change-password-confirm")).not.toBeNull();
  });

  it("hides Change password for LDAP accounts", () => {
    session.me = { username: "bob", role: "user", auth_source: "ldap" };
    render();
    expect(changePasswordButtons()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Change password");
  });
});
