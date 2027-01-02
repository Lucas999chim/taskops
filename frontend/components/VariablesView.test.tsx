// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VariablesView } from "@/components/VariablesView";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { clearQueryCache } from "@/lib/queryCache";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

vi.mock("@/components/SessionGate", () => ({
  useSession: () => ({
    ready: true,
    me: {
      username: "admin",
      role: "admin",
      auth_source: "local",
      is_global_admin: true,
      can_read_variables: true,
    },
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const VARIABLE_ROW = {
  id: 7,
  key: "API_BASE_URL",
  value: "https://api.example.com",
  is_secret: false,
  has_value: true,
  value_masked: null,
  description: "Primary API base",
  team_id: null,
  team_name: null,
};

describe("VariablesView delete references", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearQueryCache();
    apiFetchMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    clearQueryCache();
  });

  function renderView(node: ReactNode = <VariablesView />) {
    act(() => root.render(<UIProvider>{node}</UIProvider>));
  }

  async function openDeleteDialog() {
    const mobileDelete = Array.from(
      container.querySelectorAll('[data-testid="variables-mobile-list"] button'),
    ).find((btn) => btn.textContent?.trim() === "Delete");
    expect(mobileDelete).toBeTruthy();
    await act(async () => {
      mobileDelete!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  function dialogDeleteButton(): HTMLButtonElement {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    const button = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Delete",
    );
    expect(button).toBeTruthy();
    return button as HTMLButtonElement;
  }

  it("shows visible referencing tasks and hidden count without blocking delete", async () => {
    apiFetchMock.mockImplementation((path, init) => {
      if (path === "/variables") return Promise.resolve(jsonResponse([VARIABLE_ROW]));
      if (path === "/teams") return Promise.resolve(jsonResponse([]));
      if (path === "/variables/7/references") {
        return Promise.resolve(
          jsonResponse({
            variable_id: 7,
            key: "API_BASE_URL",
            tasks: [
              { id: 101, name: "Nightly Sync" },
              { id: 102, name: "Hourly Export" },
            ],
            hidden_count: 2,
          }),
        );
      }
      if (path === "/variables/7" && init?.method === "DELETE") {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(jsonResponse({}));
    });

    renderView();
    await flush();
    await openDeleteDialog();
    await flush();

    const warning = document.querySelector('[data-testid="variable-refs-warning"]');
    expect(warning).toBeTruthy();
    expect(warning!.textContent).toContain("Referenced by 4 tasks");
    expect(warning!.textContent).toContain("Nightly Sync");
    expect(warning!.textContent).toContain("Hourly Export");
    expect(warning!.textContent).toContain("Also referenced by 2 other tasks you cannot view.");

    const confirm = dialogDeleteButton();
    expect(confirm.disabled).toBe(false);
    await act(async () => {
      confirm.click();
    });
    await flush();

    expect(apiFetchMock).toHaveBeenCalledWith("/variables/7", { method: "DELETE" });
  });

  it("keeps delete enabled while reference lookup is pending or fails", async () => {
    let rejectRefs: (reason?: unknown) => void = () => {};
    apiFetchMock.mockImplementation((path) => {
      if (path === "/variables") return Promise.resolve(jsonResponse([VARIABLE_ROW]));
      if (path === "/teams") return Promise.resolve(jsonResponse([]));
      if (path === "/variables/7/references") {
        return new Promise<Response>((_resolve, reject) => {
          rejectRefs = reject;
        });
      }
      return Promise.resolve(jsonResponse({}));
    });

    renderView();
    await flush();
    await openDeleteDialog();

    expect(document.querySelector('[data-testid="variable-refs-loading"]')).toBeTruthy();
    expect(dialogDeleteButton().disabled).toBe(false);

    await act(async () => {
      rejectRefs(new Error("network down"));
    });
    await flush();

    expect(document.body.textContent).toContain("Could not check task references");
    expect(dialogDeleteButton().disabled).toBe(false);
  });
});
