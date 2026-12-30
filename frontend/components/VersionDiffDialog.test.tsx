// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VersionDiffDialog } from "@/components/VersionDiffDialog";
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

const START_V1 = {
  id: "start",
  display_name: "Start",
  operator: "start",
  config: {},
  inputs: [{ name: "greeting", type: "string", required: true, sensitive: false }],
  position: { x: 40, y: 120 },
};

const START_V2 = {
  ...START_V1,
  inputs: [{ name: "greeting", type: "string", required: false, sensitive: false }],
};

const WRITE_V1 = {
  id: "write",
  display_name: "Write rows",
  operator: "bash",
  pass_output_to_downstream: false,
  config: { command: "echo one\nold line" },
  position: { x: 340, y: 120 },
};

const WRITE_V2 = {
  ...WRITE_V1,
  config: { command: "echo one\nnew line" },
};

const LEGACY = {
  id: "legacy",
  display_name: "Legacy wait",
  operator: "timedelta",
  pass_output_to_downstream: false,
  config: { seconds: 5 },
  position: { x: 340, y: 280 },
};

const NOTIFY = {
  id: "notify",
  display_name: "Notify",
  operator: "bash",
  pass_output_to_downstream: false,
  config: { command: "echo notify" },
  position: { x: 640, y: 120 },
};

const V1 = {
  nodes: [START_V1, WRITE_V1, LEGACY],
  edges: [
    { source: "start", target: "write" },
    { source: "start", target: "legacy" },
  ],
  variables: [{ name: "env", value: "dev" }],
};

const V2 = {
  nodes: [START_V2, WRITE_V2, NOTIFY],
  edges: [
    { source: "start", target: "write" },
    { source: "write", target: "notify" },
  ],
  variables: [{ name: "env", value: "prod" }],
};

const DRAFT = {
  ...V2,
  nodes: [
    START_V2,
    { ...WRITE_V2, config: { command: "echo one\nnew line\necho draft only" } },
    NOTIFY,
  ],
};

const VERSION_LIST = [
  { id: 12, version: 2, is_active: true, archived: false, definition: V2 },
  { id: 11, version: 1, is_active: false, archived: false, definition: V1 },
];

function detail(id: number, version: number, definition: unknown, active = false) {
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

type Routes = Record<string, () => Response>;

function routeTable(overrides: Partial<Record<string, () => Response>> = {}): Routes {
  return {
    "/dags/7/versions": () => jsonResponse(VERSION_LIST),
    "/dags/7/draft": () => jsonResponse({ definition: DRAFT, workdir_root: "/work" }),
    "/dags/7/versions/11": () => jsonResponse(detail(11, 1, V1)),
    "/dags/7/versions/12": () => jsonResponse(detail(12, 2, V2, true)),
    ...overrides,
  };
}

function installRoutes(routes: Routes) {
  apiFetchMock.mockImplementation(async (input) => {
    const url = String(input);
    const handler = routes[url];
    if (!handler) throw new Error(`unexpected request: ${url}`);
    return handler();
  });
}

function callsTo(url: string): number {
  return apiFetchMock.mock.calls.filter(([input]) => String(input) === url).length;
}

function selectByLabel(label: string): HTMLSelectElement {
  const select = document.querySelector(`select[aria-label="${label}"]`);
  if (!(select instanceof HTMLSelectElement)) throw new Error(`missing select ${label}`);
  return select;
}

function changeSelect(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  act(() => {
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function buttonByText(text: string, root: ParentNode = document): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === text,
  );
  if (!button) throw new Error(`missing button ${text}`);
  return button;
}

describe("VersionDiffDialog", () => {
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

  function render(node: ReactNode) {
    act(() => root.render(node));
  }

  it("fetches version details on demand and renders summary, nodes, edges, and line diffs", async () => {
    installRoutes(routeTable());
    render(
      <VersionDiffDialog
        open
        onOpenChange={() => undefined}
        taskId={7}
        initialBase="version:11"
        initialTarget="version:12"
      />,
    );
    await flush();

    expect(callsTo("/dags/7/versions")).toBe(1);
    expect(callsTo("/dags/7/versions/11")).toBe(1);
    expect(callsTo("/dags/7/versions/12")).toBe(1);
    expect(callsTo("/dags/7/draft")).toBe(1);

    const baseSelect = selectByLabel("Base version");
    const targetSelect = selectByLabel("Target version");
    expect(baseSelect.value).toBe("version:11");
    expect(targetSelect.value).toBe("version:12");
    expect(Array.from(baseSelect.options).map((option) => option.textContent)).toEqual([
      "v2 (Active)",
      "v1",
      "Current Draft",
    ]);

    const summary = document.querySelector('[data-testid="version-diff-summary"]');
    expect(summary?.textContent?.replace(/\s+/g, " ").trim()).toBe(
      "+1 added · -1 removed · ~1 modified nodes · ±2 edges",
    );
    expect(document.querySelector('[data-testid="version-diff-task-summary"]')?.textContent).toContain(
      "2 task settings",
    );

    // Changed only is on by default, so the unchanged Start node is hidden.
    expect(document.querySelector('[data-testid="diff-node-start"]')).toBeNull();
    const write = document.querySelector('[data-testid="diff-node-write"]');
    expect(write?.getAttribute("data-status")).toBe("modified");
    expect(write?.querySelector('[data-field-path="config.command"]')).not.toBeNull();
    expect(write?.textContent).toContain("command");
    const addedLine = write?.querySelector('[data-line-type="add"]');
    const removedLine = write?.querySelector('[data-line-type="remove"]');
    expect(addedLine?.textContent).toMatch(/\+ ?new line/);
    expect(removedLine?.textContent).toMatch(/- ?old line/);

    const notify = document.querySelector('[data-testid="diff-node-notify"]');
    expect(notify?.getAttribute("data-status")).toBe("added");
    expect(notify?.textContent).toContain("echo notify");
    const legacy = document.querySelector('[data-testid="diff-node-legacy"]');
    expect(legacy?.getAttribute("data-status")).toBe("removed");
    expect(legacy?.textContent).toContain('"seconds": 5');

    // Status badges use sentence case without uppercase styling.
    const statusBadges: Array<[Element | null | undefined, string]> = [
      [write?.querySelector("span.rounded-full"), "Modified"],
      [notify?.querySelector("span.rounded-full"), "Added"],
      [legacy?.querySelector("span.rounded-full"), "Removed"],
    ];
    for (const [badge, expected] of statusBadges) {
      expect(badge?.textContent).toBe(expected);
      expect(badge?.className).not.toContain("uppercase");
    }

    const edges = document.querySelector('[data-testid="version-diff-edges"]');
    expect(edges?.querySelector('[data-testid="diff-edge-0"]')?.textContent).toContain(
      "start → legacy",
    );
    expect(edges?.querySelector('[data-testid="diff-edge-0"]')?.getAttribute("data-status")).toBe(
      "removed",
    );
    expect(edges?.querySelector('[data-testid="diff-edge-1"]')?.textContent).toContain(
      "write → notify",
    );
    expect(edges?.querySelector('[data-testid="diff-edge-1"]')?.getAttribute("data-status")).toBe(
      "added",
    );

    const taskChanges = document.querySelector('[data-testid="version-diff-task-changes"]');
    expect(taskChanges?.textContent).toContain("env");
    expect(taskChanges?.textContent).toContain("greeting");
    expect(taskChanges?.textContent).toContain("prod");
    expect(taskChanges?.textContent).toContain("dev");

    // Collapse and expand the modified node.
    const toggle = write?.querySelector("button") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-testid="diff-node-write"]')?.textContent).not.toContain(
      "new line",
    );
    act(() => toggle.click());
    expect(document.querySelector('[data-testid="diff-node-write"]')?.textContent).toContain(
      "new line",
    );

    // Turning off "Changed only" reveals unchanged nodes and edges.
    const filter = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(filter.checked).toBe(true);
    act(() => filter.click());
    await flush();
    expect(filter.checked).toBe(false);
    const startRow = document.querySelector('[data-testid="diff-node-start"]');
    expect(startRow?.getAttribute("data-status")).toBe("unchanged");
    expect(startRow?.textContent).toContain("Start");
    const allEdges = document.querySelector('[data-testid="version-diff-edges"]');
    expect(allEdges?.textContent).toContain("start → write");

    act(() => filter.click());
    await flush();
    expect(document.querySelector('[data-testid="diff-node-start"]')).toBeNull();
  });

  it("shows the clean No differences state for identical snapshots and reuses cached details", async () => {
    installRoutes(routeTable());
    render(
      <VersionDiffDialog
        open
        onOpenChange={() => undefined}
        taskId={7}
        initialBase="version:11"
        initialTarget="version:12"
      />,
    );
    await flush();
    expect(callsTo("/dags/7/versions/11")).toBe(1);
    expect(callsTo("/dags/7/versions/12")).toBe(1);

    changeSelect(selectByLabel("Target version"), "version:11");
    await flush();
    const empty = document.querySelector('[data-testid="version-diff-empty"]');
    expect(empty?.textContent).toContain("No differences");
    expect(
      document
        .querySelector('[data-testid="version-diff-summary"]')
        ?.textContent?.replace(/\s+/g, " "),
    ).toContain("+0 added · -0 removed · ~0 modified nodes · ±0 edges");
    // v1 was already cached, so no extra detail request was needed.
    expect(callsTo("/dags/7/versions/11")).toBe(1);

    changeSelect(selectByLabel("Target version"), "version:12");
    await flush();
    expect(callsTo("/dags/7/versions/12")).toBe(1);
    expect(document.querySelector('[data-testid="diff-node-write"]')).not.toBeNull();
  });

  it("compares the active version with the current draft and hides unchanged edges", async () => {
    installRoutes(routeTable());
    render(
      <VersionDiffDialog
        open
        onOpenChange={() => undefined}
        taskId={7}
        initialBase="version:12"
        initialTarget="draft"
      />,
    );
    await flush();

    expect(selectByLabel("Base version").value).toBe("version:12");
    expect(selectByLabel("Base version").selectedOptions[0]?.textContent).toBe("v2 (Active)");
    expect(selectByLabel("Target version").value).toBe("draft");
    expect(selectByLabel("Target version").selectedOptions[0]?.textContent).toBe("Current Draft");
    expect(callsTo("/dags/7/versions/12")).toBe(1);
    expect(callsTo("/dags/7/draft")).toBe(1);
    expect(
      document
        .querySelector('[data-testid="version-diff-summary"]')
        ?.textContent?.replace(/\s+/g, " "),
    ).toContain("+0 added · -0 removed · ~1 modified nodes · ±0 edges");
    const write = document.querySelector('[data-testid="diff-node-write"]');
    expect(write?.textContent).toContain("echo draft only");
    expect(write?.textContent).toContain("new line");
    expect(document.querySelector('[data-testid="version-diff-edges"]')).toBeNull();

    const filter = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    act(() => filter.click());
    await flush();
    const edges = document.querySelector('[data-testid="version-diff-edges"]');
    expect(edges?.textContent).toContain("start → write");
    expect(edges?.textContent).toContain("write → notify");
  });

  it("surfaces a detail error and retries the failed snapshot", async () => {
    let attempts = 0;
    installRoutes(
      routeTable({
        "/dags/7/versions/11": () => {
          attempts += 1;
          if (attempts === 1) return jsonResponse({ detail: "forbidden" }, 403);
          return jsonResponse(detail(11, 1, V1));
        },
      }),
    );
    render(
      <VersionDiffDialog
        open
        onOpenChange={() => undefined}
        taskId={7}
        initialBase="version:11"
        initialTarget="version:12"
      />,
    );
    await flush();

    const alert = document.querySelector('[data-testid="version-diff-error"]');
    expect(alert?.textContent).toContain("forbidden");
    expect(document.querySelector('[data-testid="version-diff-summary"]')).toBeNull();

    act(() => buttonByText("Retry").click());
    await flush();
    expect(attempts).toBe(2);
    expect(document.querySelector('[data-testid="version-diff-error"]')).toBeNull();
    expect(document.querySelector('[data-testid="diff-node-notify"]')).not.toBeNull();
  });

  it("shows an unavailable state when there is nothing to compare", async () => {
    installRoutes(
      routeTable({
        "/dags/7/versions": () => jsonResponse([]),
        "/dags/7/draft": () => jsonResponse({ definition: null, workdir_root: "/work" }),
      }),
    );
    render(
      <VersionDiffDialog
        open
        onOpenChange={() => undefined}
        taskId={7}
        initialBase="version:1"
        initialTarget="draft"
      />,
    );
    await flush();

    const unavailable = document.querySelector('[data-testid="version-diff-unavailable"]');
    expect(unavailable?.textContent).toContain("Nothing to compare yet");
    expect(callsTo("/dags/7/versions/1")).toBe(0);
  });
});
