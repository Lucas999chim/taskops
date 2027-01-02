// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ImportTaskDialog } from "@/components/ImportTaskDialog";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const DOCUMENT = {
  schema_version: 1,
  exported_at: "2026-12-20T00:00:00Z",
  task: { name: "Portable Task" },
  definition: { nodes: [{ id: "db" }], edges: [] },
  connection_refs: { "1": { kind: "data_source", name: "Prod DB" } },
};

describe("ImportTaskDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;
  let onImported: ReturnType<typeof vi.fn<(taskId: number) => void>>;

  beforeEach(() => {
    apiFetchMock.mockReset();
    onOpenChange = vi.fn<(open: boolean) => void>();
    onImported = vi.fn<(taskId: number) => void>();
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

  function pasteDocument() {
    const textarea = document.getElementById("import-task-json") as HTMLTextAreaElement;
    act(() => setTextareaValue(textarea, JSON.stringify(DOCUMENT)));
  }

  function clickButton(label: string) {
    const button = Array.from(document.querySelectorAll("button")).find(
      (item) => item.textContent?.trim() === label,
    );
    expect(button, label).toBeTruthy();
    act(() => button!.click());
  }

  it("previews nodes count and missing connections, then imports with the chosen name", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse({
        dry_run: true,
        name: "Imported Name",
        description: null,
        concurrency: 1,
        pass_output_to_downstream: false,
        folder_id: null,
        published: false,
        schedule_enabled: false,
        nodes_count: 2,
        edges_count: 1,
        matched_connections: 0,
        permissions: [],
        warnings: {
          missing_connections: [
            { node_id: "db", field: "data_source", kind: "data_source", name: "Prod DB" },
          ],
        },
        definition: DOCUMENT.definition,
      }),
    );
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          dry_run: false,
          id: 42,
          name: "Imported Name",
          nodes_count: 2,
          edges_count: 1,
          warnings: {
            missing_connections: [
              { node_id: "db", field: "data_source", kind: "data_source", name: "Prod DB" },
            ],
          },
          definition: DOCUMENT.definition,
        },
        201,
      ),
    );
    render(
      <UIProvider>
        <ImportTaskDialog
          open
          onOpenChange={onOpenChange}
          folders={[{ id: 3, name: "Ops", can_create_task: true }]}
          admin={false}
          onImported={onImported}
        />
      </UIProvider>,
    );

    pasteDocument();
    const nameInput = document.getElementById("import-task-name") as HTMLInputElement;
    expect(nameInput.value).toBe("Portable Task");
    act(() => setInputValue(nameInput, "Imported Name"));

    await act(async () => {
      clickButton("Preview");
    });
    expect(apiFetchMock).toHaveBeenCalledWith("/dags/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        document: DOCUMENT,
        name: "Imported Name",
        folder_id: 3,
        dry_run: true,
      }),
    });
    expect(document.body.textContent).toContain("2 nodes");
    expect(document.body.textContent).toContain("Missing connections (1)");
    expect(document.body.textContent).toContain("Prod DB");

    await act(async () => {
      clickButton("Import task");
    });
    const secondCall = apiFetchMock.mock.calls[1];
    expect(secondCall?.[0]).toBe("/dags/import");
    expect(JSON.parse(String(secondCall?.[1]?.body))).toMatchObject({
      name: "Imported Name",
      folder_id: 3,
      dry_run: false,
    });
    expect(onImported).toHaveBeenCalledWith(42);
    expect(document.body.textContent).toContain("Task imported");
  });

  it("keeps the dialog open with the 409 duplicate-name message", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: "dag name already exists" }, 409),
    );
    render(
      <UIProvider>
        <ImportTaskDialog
          open
          onOpenChange={onOpenChange}
          folders={[{ id: 3, name: "Ops", can_create_task: true }]}
          admin={false}
          onImported={onImported}
        />
      </UIProvider>,
    );
    pasteDocument();
    await act(async () => {
      clickButton("Preview");
    });
    expect(document.body.textContent).toContain("A task with this name already exists");
    expect(onImported).not.toHaveBeenCalled();
  });

  it("shows a parse error without calling the API", async () => {
    render(
      <UIProvider>
        <ImportTaskDialog
          open
          onOpenChange={onOpenChange}
          folders={[{ id: 3, name: "Ops", can_create_task: true }]}
          admin={false}
          onImported={onImported}
        />
      </UIProvider>,
    );
    pasteDocument();
    const textarea = document.getElementById("import-task-json") as HTMLTextAreaElement;
    act(() => setTextareaValue(textarea, "{broken"));
    await act(async () => {
      clickButton("Preview");
    });
    expect(document.body.textContent).toContain("This is not valid JSON.");
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it("renders categorized task, variable, plugin, python SDK warnings and environment notes", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse({
        dry_run: true,
        name: "Full Preflight",
        description: null,
        concurrency: 1,
        pass_output_to_downstream: false,
        folder_id: 3,
        published: false,
        schedule_enabled: false,
        nodes_count: 4,
        edges_count: 2,
        matched_connections: 0,
        permissions: [],
        warnings: {
          missing_connections: [
            { node_id: "py", field: "python_sdk", kind: "any", name: "Sdk DB" },
          ],
          missing_tasks: [
            { node_id: "trig", field: "target_dag_id", name: "Child Job" },
          ],
          missing_variables: [{ node_id: "sh", key: "ENV_TOKEN" }],
          missing_plugins: [{ node_id: "ext", operator: "acme_op" }],
        },
        environment_notes: {
          file_paths: [{ node_id: "sh", field: "script_path", path: "/srv/job.sh" }],
          run_as_user: "taskrunner",
          failure_alerts: {
            alert_on_failure: true,
            email_to_count: 2,
            email_cc_count: 1,
            email_bcc_count: 0,
            has_webhook_path: true,
          },
        },
        definition: DOCUMENT.definition,
      }),
    );
    render(
      <UIProvider>
        <ImportTaskDialog
          open
          onOpenChange={onOpenChange}
          folders={[{ id: 3, name: "Ops", can_create_task: true }]}
          admin={false}
          onImported={onImported}
        />
      </UIProvider>,
    );
    pasteDocument();
    await act(async () => {
      clickButton("Preview");
    });
    expect(document.body.textContent).toContain("Missing connections (1)");
    expect(document.body.textContent).toContain("Python SDK");
    expect(document.body.textContent).toContain("Missing tasks (1)");
    expect(document.body.textContent).toContain("Child Job");
    expect(document.body.textContent).toContain("Missing variables (1)");
    expect(document.body.textContent).toContain("{{ var.ENV_TOKEN }}");
    expect(document.body.textContent).toContain("Missing plugins (1)");
    expect(document.body.textContent).toContain("acme_op");
    expect(document.body.textContent).toContain("Environment checks");
    expect(document.body.textContent).toContain("/srv/job.sh");
    expect(document.body.textContent).toContain("taskrunner");
    expect(document.body.textContent).toContain("To 2 · Cc 1 · Bcc 0");
    expect(document.body.textContent).toContain("Webhook path: configured");
    // All warnings remain non-blocking: Import task button stays enabled.
    const importBtn = Array.from(document.querySelectorAll("button")).find(
      (item) => item.textContent?.trim() === "Import task",
    );
    expect(importBtn?.disabled).toBe(false);
  });
});
