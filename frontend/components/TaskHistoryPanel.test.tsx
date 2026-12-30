// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskHistoryPanel } from "@/components/TaskHistoryPanel";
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

function flush() {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const START = {
  id: "start",
  display_name: "Start",
  operator: "start",
  config: {},
  inputs: [],
  position: { x: 0, y: 0 },
};

const V1 = {
  nodes: [START, { id: "write", display_name: "Write", operator: "bash", config: { command: "echo v1" } }],
  edges: [{ source: "start", target: "write" }],
  variables: [],
};

const V2 = {
  nodes: [START, { id: "write", display_name: "Write", operator: "bash", config: { command: "echo v2" } }],
  edges: [{ source: "start", target: "write" }],
  variables: [],
};

const DRAFT = {
  nodes: [START, { id: "write", display_name: "Write", operator: "bash", config: { command: "echo draft" } }],
  edges: [{ source: "start", target: "write" }],
  variables: [],
};

const VERSION_LIST = [
  { id: 12, version: 2, is_active: true, archived: false, definition: V2 },
  { id: 11, version: 1, is_active: false, archived: false, definition: V1 },
];
const ACTIVE_VERSION_LIST = [
  { id: 12, version: 2, is_active: false, archived: false, definition: V2 },
  { id: 11, version: 1, is_active: true, archived: false, definition: V1 },
];

function detail(id: number, version: number, definition: unknown, active: boolean) {
  return {
    id,
    version,
    is_active: active,
    archived: false,
    created_at: "2026-12-20T08:00:00Z",
    created_by: null,
    definition,
  };
}

describe("TaskHistoryPanel compare actions", () => {
  let container: HTMLDivElement;
  let root: Root;
  let versions: typeof VERSION_LIST;
  let draftDefinition: unknown;

  beforeEach(() => {
    apiFetchMock.mockReset();
    versions = VERSION_LIST;
    draftDefinition = DRAFT;
    apiFetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/dags/7/runs?limit=50&offset=0") {
        return jsonResponse({ items: [], total: 0, limit: 50, offset: 0, has_more: false });
      }
      if (url === "/dags/7/versions") return jsonResponse(versions);
      if (url === "/dags/7/draft") {
        return jsonResponse({ definition: draftDefinition, workdir_root: "/work" });
      }
      if (url === "/dags/7/versions/11") {
        return jsonResponse(detail(11, 1, V1, versions === ACTIVE_VERSION_LIST));
      }
      if (url === "/dags/7/versions/12") {
        return jsonResponse(detail(12, 2, V2, versions === VERSION_LIST));
      }
      throw new Error(`unexpected request: ${url}`);
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  function render(canCompare = true) {
    act(() =>
      root.render(
        <TaskHistoryPanel
          taskId={7}
          active
          onViewRun={() => undefined}
          canCompare={canCompare}
        />,
      ),
    );
  }

  async function click(text: string) {
    const button = Array.from(document.querySelectorAll("button")).find(
      (item) => item.textContent?.trim() === text,
    );
    expect(button, text).toBeTruthy();
    await act(async () => {
      button!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();
  }

  it("offers Compare with Active when the saved draft differs and opens the draft diff", async () => {
    render();
    await flush();

    const compare = document.querySelector('[data-testid="compare-versions-button"]');
    const compareActive = document.querySelector('[data-testid="compare-with-active-button"]');
    expect(compare?.textContent).toContain("Compare");
    expect(compareActive?.textContent).toContain("Compare with Active");

    await click("Compare with Active");
    const dialog = document.querySelector('[data-testid="version-diff-dialog"]');
    expect(dialog).not.toBeNull();
    const base = document.querySelector('select[aria-label="Base version"]') as HTMLSelectElement;
    const target = document.querySelector('select[aria-label="Target version"]') as HTMLSelectElement;
    expect(base.value).toBe("version:12");
    expect(target.value).toBe("draft");
    expect(dialog?.textContent).toContain("echo draft");
    expect(dialog?.textContent).toContain("echo v2");
  });

  it("hides Compare with Active when the draft matches active and defaults Compare to v1 vs v2", async () => {
    draftDefinition = V2;
    render();
    await flush();

    expect(document.querySelector('[data-testid="compare-with-active-button"]')).toBeNull();
    await click("Compare");

    const dialog = document.querySelector('[data-testid="version-diff-dialog"]');
    expect(dialog).not.toBeNull();
    const base = document.querySelector('select[aria-label="Base version"]') as HTMLSelectElement;
    const target = document.querySelector('select[aria-label="Target version"]') as HTMLSelectElement;
    expect(base.value).toBe("version:11");
    expect(target.value).toBe("version:12");
    const summary = document.querySelector('[data-testid="version-diff-summary"]');
    expect(summary?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      "+0 added · -0 removed · ~1 modified nodes · ±0 edges",
    );
  });

  it("hides version compare actions when the caller lacks task.view_dag and task.edit", async () => {
    render(false);
    await flush();

    expect(document.querySelector('[data-testid="compare-versions-button"]')).toBeNull();
    expect(document.querySelector('[data-testid="compare-with-active-button"]')).toBeNull();
  });

  it("anchors Compare with Active to the active version when v2 is not active", async () => {
    versions = ACTIVE_VERSION_LIST;
    render();
    await flush();

    expect(document.querySelector('[data-testid="compare-with-active-button"]')).not.toBeNull();
    await click("Compare with Active");
    const base = document.querySelector('select[aria-label="Base version"]') as HTMLSelectElement;
    expect(base.value).toBe("version:11");
    expect(base.selectedOptions[0]?.textContent).toBe("v1 (Active)");
  });
});
