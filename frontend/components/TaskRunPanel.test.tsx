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
});
