// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RolesPanel } from "@/components/AdminAccessPanels";
import { ServiceAccounts } from "@/components/AdminView";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { clearQueryCache } from "@/lib/queryCache";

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

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonByText(label: string, root: ParentNode = document): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === label,
  );
  expect(found, `button ${label}`).toBeTruthy();
  return found as HTMLButtonElement;
}

function openActionsMenu(label: string) {
  const trigger = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  expect(trigger, `trigger ${label}`).toBeTruthy();
  act(() => {
    trigger!.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
}

const RUNNER_ROLE = {
  id: 2,
  name: "Runner",
  permissions: ["task.download_artifacts", "task.trigger", "task.view"],
  is_system: true,
  default_permissions: ["task.download_artifacts", "task.trigger", "task.view"],
  is_customized: false,
  in_use: 0,
  usage_counts: { tasks: 0, folders: 0, service_accounts: 0 },
};

const BILLING_ROLE = {
  id: 9,
  name: "Billing Role",
  permissions: ["task.view", "task.view_logs"],
  is_system: false,
  default_permissions: null,
  is_customized: false,
  in_use: 4,
  usage_counts: { tasks: 1, folders: 1, service_accounts: 2 },
};

const BILLING_USAGE = {
  tasks: [
    {
      dag_id: 5,
      dag_name: "Nightly Billing",
      folder_name: "Finance",
      subject_type: "user",
      subject_id: "alice",
      subject_label: "alice",
      effect: "allow",
    },
    {
      dag_id: 5,
      dag_name: "Nightly Billing",
      folder_name: "Finance",
      subject_type: "team",
      subject_id: "3",
      subject_label: "Data Platform",
      effect: "deny",
    },
  ],
  folders: [
    {
      folder_id: 4,
      folder_name: "Finance",
      subject_type: "team",
      subject_id: "3",
      subject_label: "Data Platform",
      effect: "allow",
    },
  ],
  service_accounts: [
    { id: 1, name: "billing-sync", client_id: "cid-billing", enabled: true },
    { id: 2, name: "etl-bot", client_id: "cid-etl", enabled: false },
  ],
};

const SERVICE_ACCOUNT = {
  id: 7,
  name: "billing-sync",
  client_id: "cid-1",
  enabled: true,
  role_id: 2,
  role_name: "Runner",
  role_permissions: RUNNER_ROLE.permissions,
  tasks: [],
  secrets: [],
};

describe("Admin role usage and API client role binding", () => {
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
  });

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function mockRolesApi(usage: unknown = BILLING_USAGE) {
    apiFetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/roles" && method === "GET") {
        return jsonResponse([RUNNER_ROLE, BILLING_ROLE]);
      }
      if (path === "/roles/9/usage") {
        return jsonResponse(usage);
      }
      if (path === "/roles/9" && method === "DELETE") {
        return jsonResponse(
          { detail: "role is in use by 2 API client(s): billing-sync, etl-bot" },
          409,
        );
      }
      throw new Error(`unexpected fetch ${method} ${path}`);
    });
  }

  it("opens role usage from In use and lists tasks, folders and API clients with search", async () => {
    mockRolesApi();
    act(() =>
      root.render(
        <UIProvider>
          <RolesPanel canManage />
        </UIProvider>,
      ),
    );
    await settle();

    const inUse = document.querySelector<HTMLButtonElement>(
      '[data-testid="role-in-use-Billing Role"]',
    );
    expect(inUse).toBeTruthy();
    expect(inUse!.textContent).toBe("4");
    act(() => inUse!.click());
    await settle();

    expect(apiFetchMock).toHaveBeenCalledWith("/roles/9/usage");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain("Role usage · Billing Role");
    const tasks = document.querySelector<HTMLElement>('[data-testid="role-usage-tasks"]');
    const folders = document.querySelector<HTMLElement>('[data-testid="role-usage-folders"]');
    const clients = document.querySelector<HTMLElement>('[data-testid="role-usage-api-clients"]');
    expect(tasks!.textContent).toContain("Nightly Billing");
    expect(tasks!.textContent).toContain("Folder: Finance");
    expect(tasks!.textContent).toContain("User: alice");
    expect(tasks!.textContent).toContain("Team: Data Platform");
    expect(tasks!.textContent).toContain("Allow");
    expect(tasks!.textContent).toContain("Deny");
    expect(folders!.textContent).toContain("Finance");
    expect(folders!.textContent).toContain("Team: Data Platform");
    expect(clients!.textContent).toContain("billing-sync");
    expect(clients!.textContent).toContain("cid-etl");
    expect(clients!.textContent).toContain("Disabled");

    const search = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search role usage"]',
    );
    expect(search).toBeTruthy();
    act(() => setInputValue(search!, "etl-bot"));
    expect(tasks!.textContent).toContain("No tasks match this search.");
    expect(folders!.textContent).toContain("No folders match this search.");
    expect(clients!.textContent).toContain("etl-bot");
    expect(clients!.textContent).not.toContain("billing-sync");

    act(() => setInputValue(search!, "nobody-uses-this"));
    expect(tasks!.textContent).toContain("No tasks match this search.");
    expect(folders!.textContent).toContain("No folders match this search.");
    expect(clients!.textContent).toContain("No API clients match this search.");
  });

  it("shows empty states for every usage section when nothing uses the role", async () => {
    mockRolesApi({ tasks: [], folders: [], service_accounts: [] });
    act(() =>
      root.render(
        <UIProvider>
          <RolesPanel canManage />
        </UIProvider>,
      ),
    );
    await settle();
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="role-in-use-Billing Role"]')!
        .click(),
    );
    await settle();
    expect(document.querySelector('[data-testid="role-usage-tasks"]')!.textContent).toContain(
      "No tasks are using this role.",
    );
    expect(document.querySelector('[data-testid="role-usage-folders"]')!.textContent).toContain(
      "No folders are using this role.",
    );
    expect(
      document.querySelector('[data-testid="role-usage-api-clients"]')!.textContent,
    ).toContain("No API clients are using this role.");
  });

  it("offers View usage in the action menu and surfaces the delete conflict detail", async () => {
    mockRolesApi();
    act(() =>
      root.render(
        <UIProvider>
          <RolesPanel canManage />
        </UIProvider>,
      ),
    );
    await settle();

    openActionsMenu("Actions for Billing Role");
    await settle();
    const viewUsage = document.querySelector<HTMLButtonElement>(
      '[data-testid="role-view-usage-Billing Role"]',
    );
    expect(viewUsage).toBeTruthy();
    act(() => viewUsage!.click());
    await settle();
    expect(apiFetchMock).toHaveBeenCalledWith("/roles/9/usage");
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      "Role usage · Billing Role",
    );
    act(() => buttonByText("Close", document.querySelector('[role="dialog"]')!).click());
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    openActionsMenu("Actions for Billing Role");
    await settle();
    const menuItems = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const deleteItem = menuItems.find((item) => item.textContent?.trim() === "Delete");
    expect(deleteItem).toBeTruthy();
    act(() => deleteItem!.click());
    await settle();
    const confirmDelete = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (item) => item.textContent?.trim() === "Delete" && item.closest('[role="dialog"]'),
    );
    expect(confirmDelete).toBeTruthy();
    act(() => confirmDelete!.click());
    await settle();
    const banner = document.querySelector<HTMLElement>('[data-testid="role-action-error"]');
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain(
      "role is in use by 2 API client(s): billing-sync, etl-bot",
    );
  });

  it("creates and edits an API client with a selected role and permission preview", async () => {
    let createdBody: Record<string, unknown> | null = null;
    let patchedBody: Record<string, unknown> | null = null;
    apiFetchMock.mockImplementation(async (input, init) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/service-accounts" && method === "GET") {
        return jsonResponse([SERVICE_ACCOUNT]);
      }
      if (path === "/dags" && method === "GET") {
        return jsonResponse([]);
      }
      if (path === "/roles" && method === "GET") {
        return jsonResponse([RUNNER_ROLE, BILLING_ROLE]);
      }
      if (path === "/service-accounts" && method === "POST") {
        createdBody = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse(
          {
            ...SERVICE_ACCOUNT,
            id: 8,
            name: createdBody!.name,
            role_id: BILLING_ROLE.id,
            role_name: BILLING_ROLE.name,
            role_permissions: BILLING_ROLE.permissions,
            client_secret: "secret-once",
          },
          201,
        );
      }
      if (path === "/service-accounts/7" && method === "PATCH") {
        patchedBody = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({
          ...SERVICE_ACCOUNT,
          role_id: patchedBody!.role_id,
          role_name: BILLING_ROLE.name,
          role_permissions: BILLING_ROLE.permissions,
        });
      }
      throw new Error(`unexpected fetch ${method} ${path}`);
    });

    act(() =>
      root.render(
        <UIProvider>
          <ServiceAccounts />
        </UIProvider>,
      ),
    );
    await settle();

    const row = Array.from(document.querySelectorAll("tr")).find((item) =>
      item.textContent?.includes("billing-sync"),
    );
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain("Runner");

    act(() => buttonByText("+ Create service account").click());
    await settle();
    const createDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(createDialog).toBeTruthy();
    const roleCombo = createDialog!.querySelector<HTMLButtonElement>(
      'button[role="combobox"][aria-label="Role"]',
    );
    expect(roleCombo).toBeTruthy();
    expect(roleCombo!.textContent).toContain("Runner (System)");
    const preview = () => document.querySelector<HTMLElement>('[data-testid="role-permission-preview"]');
    expect(preview()!.textContent).toContain("Run task");
    expect(preview()!.textContent).toContain("View tasks & runs");

    act(() => roleCombo!.click());
    await settle();
    const billingOption = document.querySelector<HTMLButtonElement>(
      'button[role="option"][data-value="9"]',
    );
    expect(billingOption).toBeTruthy();
    act(() => billingOption!.click());
    await settle();
    expect(preview()!.textContent).toContain("View technical logs");
    expect(preview()!.textContent).not.toContain("Run task");

    const nameInput = createDialog!.querySelector<HTMLInputElement>(
      'input[aria-label="Service account name"]',
    );
    act(() => setInputValue(nameInput!, "new-billing-client"));
    act(() => buttonByText("Create service account", createDialog!).click());
    await settle();
    expect(createdBody).toEqual({
      name: "new-billing-client",
      dag_ids: [],
      role_id: 9,
    });
    const secretDialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
      (dialog) => dialog.textContent?.includes("Secret created for new-billing-client"),
    );
    expect(secretDialog).toBeTruthy();
    act(() => buttonByText("I saved it", secretDialog!).click());
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    openActionsMenu("Actions for billing-sync");
    await settle();
    const editItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === "Edit tasks");
    expect(editItem).toBeTruthy();
    act(() => editItem!.click());
    await settle();
    const editDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(editDialog).toBeTruthy();
    expect(editDialog!.textContent).toContain("Edit API client · billing-sync");
    const editCombo = editDialog!.querySelector<HTMLButtonElement>(
      'button[role="combobox"][aria-label="Role"]',
    );
    expect(editCombo!.textContent).toContain("Runner (System)");
    act(() => editCombo!.click());
    await settle();
    const editOption = document.querySelector<HTMLButtonElement>(
      'button[role="option"][data-value="9"]',
    );
    expect(editOption).toBeTruthy();
    act(() => editOption!.click());
    await settle();
    act(() => buttonByText("Save", editDialog!).click());
    await settle();
    expect(patchedBody).toEqual({ dag_ids: [], role_id: 9 });
  });
});
