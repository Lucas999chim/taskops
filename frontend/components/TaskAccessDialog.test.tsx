// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskAccessDialog } from "@/components/TaskAccessDialog";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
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

describe("TaskAccessDialog stable entries region", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    apiFetchMock.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  it("keeps a consistent min-height region across loading, empty, and loaded states", async () => {
    let resolveAcls: (res: Response) => void = () => {};
    apiFetchMock.mockImplementation((path) => {
      if (path === "/dags/12/acls") {
        return new Promise<Response>((resolve) => {
          resolveAcls = resolve;
        });
      }
      if (path === "/roles") {
        return Promise.resolve(
          jsonResponse([{ id: 1, name: "Viewer", permissions: ["task.view"], is_system: true }]),
        );
      }
      if (path === "/teams") return Promise.resolve(jsonResponse([]));
      if (path === "/users") {
        return Promise.resolve(jsonResponse([{ username: "alice", is_active: true }]));
      }
      return Promise.resolve(jsonResponse({}));
    });

    act(() =>
      root.render(
        <UIProvider>
          <TaskAccessDialog dagId={12} open={true} onOpenChange={() => {}} />
        </UIProvider>,
      ),
    );
    await flush();

    const loadingRegion = document.querySelector('[data-testid="access-entries-region"]');
    expect(loadingRegion).toBeTruthy();
    expect(loadingRegion!.className).toContain("min-h-[168px]");
    expect(loadingRegion!.textContent).toContain("Loading…");
    const loadingRoleSelect = document.querySelector('[aria-label="New ACL role"]');
    expect(loadingRoleSelect).toBeTruthy();
    expect(loadingRoleSelect!.textContent).toContain("Loading…");
    expect(loadingRoleSelect!.textContent).not.toContain("1");

    await act(async () => {
      resolveAcls(jsonResponse({ entries: [] }));
    });
    await flush();

    const emptyRegion = document.querySelector('[data-testid="access-entries-region"]');
    expect(emptyRegion).toBeTruthy();
    expect(emptyRegion!.className).toContain("min-h-[168px]");
    expect(emptyRegion!.textContent).toContain("No task entries. Folder access still applies.");
    const loadedRoleSelect = document.querySelector('[aria-label="New ACL role"]');
    expect(loadedRoleSelect).toBeTruthy();
    expect(loadedRoleSelect!.textContent).toContain("Viewer");
    expect(loadedRoleSelect!.textContent).not.toContain("1");
  });
});
