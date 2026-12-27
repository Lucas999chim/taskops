// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskRunPanel } from "@/components/TaskRunPanel";
import { clearQueryCache, setQueryCache, setQueryCacheOwner } from "@/lib/queryCache";
import { endSessionEnd } from "@/lib/session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(container?.querySelectorAll("button") ?? []).find(
    (btn) => btn.textContent?.trim() === label,
  );
}

describe("TaskRunPanel retry and cache behavior", () => {
  beforeEach(() => {
    endSessionEnd();
    clearQueryCache();
    setQueryCacheOwner("admin");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    endSessionEnd();
    clearQueryCache();
    vi.restoreAllMocks();
  });

  it("retries input-schema after versions succeeded and keeps cached version id", async () => {
    let versionCalls = 0;
    let schemaCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/dags/42/versions")) {
        versionCalls += 1;
        if (versionCalls === 1) {
          return jsonResponse(500, { detail: "Versions unavailable" });
        }
        return jsonResponse(200, [{ id: 101, version: 1, status: "active" }]);
      }
      if (url.includes("/dags/42/input-schema")) {
        schemaCalls += 1;
        if (schemaCalls === 1) {
          return jsonResponse(503, { detail: "Schema unavailable" });
        }
        return jsonResponse(200, {
          dag_version_id: 101,
          fields: [{ name: "greeting", type: "string", required: true, sensitive: false }],
        });
      }
      if (url.endsWith("/dags/42")) {
        return jsonResponse(200, { id: 42, can_select_version: true });
      }
      return jsonResponse(404, { detail: "Not found" });
    });

    await act(async () => {
      root?.render(
        <TaskRunPanel
          taskId={42}
          published
          canTrigger
          canCancel
          viewRunId={null}
          refreshToken={0}
          onViewRun={() => {}}
        />,
      );
    });
    await flush();

    expect(versionCalls).toBe(1);
    expect(schemaCalls).toBe(0);
    expect(container?.textContent).toContain("Versions unavailable");

    // First Retry: versions succeeds (caches version meta), schema fails with 503.
    await act(async () => {
      findButton("Retry")?.click();
    });
    await flush();

    expect(versionCalls).toBe(2);
    expect(schemaCalls).toBe(1);
    expect(container?.textContent).toContain("Schema unavailable");

    // Second Retry: versions returns same version id from cache/server; schema MUST retry.
    await act(async () => {
      findButton("Retry")?.click();
    });
    await flush();

    expect(versionCalls).toBe(3);
    expect(schemaCalls).toBe(2);
    expect(container?.textContent).not.toContain("Inputs could not be loaded");
    expect(container?.textContent).not.toContain("No inputs. This task runs with its published defaults.");
    const label = Array.from(container?.querySelectorAll("label") ?? []).find((el) =>
      el.textContent?.includes("greeting"),
    );
    expect(label).toBeTruthy();
  });

  it("does not clear version error or refetch schema when retry fails on versions", async () => {
    let versionCalls = 0;
    let schemaCalls = 0;

    setQueryCache("task-versions:42", {
      options: [{ id: 101, version: 1, status: "active" }],
      canSelectVersion: true,
      chosenId: 101,
      chosenVersion: 1,
      unpublished: false,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/dags/42/versions")) {
        versionCalls += 1;
        if (versionCalls === 1) {
          return jsonResponse(200, [{ id: 101, version: 1, status: "active" }]);
        }
        return jsonResponse(500, { detail: "Versions down" });
      }
      if (url.includes("/dags/42/input-schema")) {
        schemaCalls += 1;
        return jsonResponse(503, { detail: "Schema unavailable" });
      }
      if (url.endsWith("/dags/42")) {
        return jsonResponse(200, { id: 42, can_select_version: true });
      }
      return jsonResponse(404, { detail: "Not found" });
    });

    await act(async () => {
      root?.render(
        <TaskRunPanel
          taskId={42}
          published
          canTrigger
          canCancel
          viewRunId={null}
          refreshToken={0}
          onViewRun={() => {}}
        />,
      );
    });
    await flush();

    // Warm version cache triggers only one schema call on mount.
    expect(versionCalls).toBe(1);
    expect(schemaCalls).toBe(1);
    expect(container?.textContent).toContain("Schema unavailable");

    // Retry when versions returns 500 must show versions error and not refetch schema.
    await act(async () => {
      findButton("Retry")?.click();
    });
    await flush();

    expect(versionCalls).toBe(2);
    expect(schemaCalls).toBe(1);
    expect(container?.textContent).toContain("Versions down");
  });

  it("revalidates warm-cached version and schema on mount without double-fetching schema", async () => {
    let versionCalls = 0;
    let schemaCalls = 0;

    setQueryCache("task-versions:42", {
      options: [{ id: 101, version: 1, status: "active" }],
      canSelectVersion: true,
      chosenId: 101,
      chosenVersion: 1,
      unpublished: false,
    });
    setQueryCache("task-schema:42:101", [
      { name: "greeting", type: "string", required: false, sensitive: false },
    ]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/dags/42/versions")) {
        versionCalls += 1;
        return jsonResponse(200, [{ id: 101, version: 1, status: "active" }]);
      }
      if (url.includes("/dags/42/input-schema")) {
        schemaCalls += 1;
        return jsonResponse(200, {
          dag_version_id: 101,
          fields: [{ name: "greeting", type: "string", required: false, sensitive: false }],
        });
      }
      if (url.endsWith("/dags/42")) {
        return jsonResponse(200, { id: 42, can_select_version: true });
      }
      return jsonResponse(404, { detail: "Not found" });
    });

    await act(async () => {
      root?.render(
        <TaskRunPanel
          taskId={42}
          published
          canTrigger
          canCancel
          viewRunId={null}
          refreshToken={0}
          onViewRun={() => {}}
        />,
      );
    });

    // Cached input renders immediately without loading indicator.
    expect(container?.textContent).toContain("greeting");
    expect(container?.textContent).not.toContain("Loading inputs");

    await flush();
    expect(versionCalls).toBe(1);
    expect(schemaCalls).toBe(1);
  });

  it("fetches artifacts for a viewed run and shows the bottom Run Artifacts bar only when files exist", async () => {
    let artifactList: Array<Record<string, unknown>> = [
      {
        path: "bundle.zip",
        name: "bundle.zip",
        size_bytes: 512,
        content_type: "application/zip",
        modified_at: "2026-12-26T06:00:00Z",
      },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/dags/42/versions")) {
        return jsonResponse(200, [{ id: 101, version: 1, status: "active" }]);
      }
      if (url.includes("/dags/42/input-schema")) {
        return jsonResponse(200, { dag_version_id: 101, fields: [] });
      }
      if (url.endsWith("/dags/42")) {
        return jsonResponse(200, { id: 42, can_select_version: true });
      }
      if (url.includes("/runs/99/logs")) {
        return jsonResponse(200, {
          run_id: 99,
          dag_id: 42,
          dag_name: "demo",
          status: "success",
          version: 1,
          created_at: null,
          started_at: null,
          finished_at: null,
          updated_at: "2026-12-26T06:00:00Z",
          nodes: [
            {
              node_id: "export",
              label: "export",
              operator_type: "bash",
              attempt_id: 1,
              attempt_number: 1,
              retry_index: 0,
              status: "success",
              started_at: null,
              finished_at: null,
              duration_ms: 10,
              error: null,
              log: "done\n",
              log_truncated: false,
              log_omitted: false,
              log_bytes: 5,
              failure_cause: null,
            },
          ],
        });
      }
      if (url.includes("/runs/99/artifacts")) {
        return jsonResponse(200, { artifacts: artifactList, truncated: false });
      }
      return jsonResponse(404, { detail: "Not found" });
    });

    await act(async () => {
      root?.render(
        <TaskRunPanel
          taskId={42}
          published
          canTrigger
          canCancel
          canDownloadArtifacts
          viewRunId={99}
          refreshToken={0}
          onViewRun={() => {}}
        />,
      );
    });
    await flush(10);

    const bar = container?.querySelector('[data-testid="console-artifacts-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain("bundle.zip");
    expect(bar?.textContent).toContain("512 B");
    const link = bar?.querySelector<HTMLAnchorElement>('[data-testid="console-artifact-link"]');
    expect(link?.getAttribute("href")).toBe("/api/runs/99/artifacts/bundle.zip");

    // Re-rendering with no artifacts hides the bar completely.
    artifactList = [];
    await act(async () => {
      root?.render(
        <TaskRunPanel
          taskId={42}
          published
          canTrigger
          canCancel
          canDownloadArtifacts
          viewRunId={99}
          refreshToken={1}
          onViewRun={() => {}}
        />,
      );
    });
    await flush(10);
    expect(container?.querySelector('[data-testid="console-artifacts-bar"]')).toBeNull();
  });

  it("skips fetching artifacts when canDownloadArtifacts is false", async () => {
    const requested: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith("/dags/42/versions")) {
        return jsonResponse(200, [{ id: 1, version: 1, is_active: true, archived: false }]);
      }
      if (url.endsWith("/dags/42")) {
        return jsonResponse(200, { id: 42, can_select_version: false });
      }
      if (url.includes("/input-schema")) {
        return jsonResponse(200, { fields: [] });
      }
      if (url.includes("/runs/99/logs")) {
        return jsonResponse(200, {
          run_id: 99,
          dag_id: 42,
          version: 1,
          status: "success",
          started_at: null,
          finished_at: null,
          updated_at: null,
          total_bytes: 0,
          omitted_nodes: 0,
          can_view_technical_logs: false,
          nodes: [],
        });
      }
      return jsonResponse(403, { detail: "forbidden" });
    });

    await act(async () => {
      root?.render(
        <TaskRunPanel
          taskId={42}
          published
          canTrigger
          canCancel
          canDownloadArtifacts={false}
          viewRunId={99}
          refreshToken={0}
          onViewRun={() => {}}
        />,
      );
    });
    await flush(10);

    expect(requested.some((url) => url.includes("/artifacts"))).toBe(false);
    expect(container?.querySelector('[data-testid="console-artifacts-bar"]')).toBeNull();
  });
});
