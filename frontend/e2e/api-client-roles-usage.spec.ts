import {
  expect,
  request as playwrightRequest,
  test,
  type APIResponse,
  type Page,
} from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function json<T = unknown>(response: APIResponse): Promise<T> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return (response.status() === 204 ? null : await response.json()) as T;
}

function taskDefinition() {
  return {
    nodes: [
      {
        id: "write",
        display_name: "write",
        operator: "bash",
        config: { command: "true" },
      },
    ],
    edges: [],
  };
}

test("API clients bind to roles and roles show searchable usage details", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderName = `E2E Role Usage Folder ${suffix}`;
  const teamName = `E2E Role Usage Team ${suffix}`;
  const roleName = `E2E Billing Role ${suffix}`;
  const emptyRoleName = `E2E Empty Role ${suffix}`;
  const taskAName = `E2E Role Usage Task A ${suffix}`;
  const taskBName = `E2E Role Usage Task B ${suffix}`;
  const alice = `e2e-alice-${suffix}`;
  const billingName = `billing-sync-${suffix}`;
  const etlName = `etl-bot-${suffix}`;
  const uiClientName = `ui-role-client-${suffix}`;
  const viewerName = `e2e-role-viewer-${suffix}`;
  const cleanup: string[] = [];

  try {
    const folder = await json<{ id: number }>(
      await page.request.post("/api/folders", { data: { name: folderName } }),
    );
    cleanup.push(`/api/folders/${folder.id}`);
    const team = await json<{ id: number }>(
      await page.request.post("/api/teams", { data: { name: teamName } }),
    );
    cleanup.push(`/api/teams/${team.id}`);

    const taskA = await json<{ id: number }>(
      await page.request.post("/api/dags", {
        data: { name: taskAName, concurrency: 2, folder_id: folder.id },
      }),
    );
    cleanup.push(`/api/dags/${taskA.id}`);
    await json(
      await page.request.post(`/api/dags/${taskA.id}/versions`, {
        data: { definition: taskDefinition() },
      }),
    );
    const taskB = await json<{ id: number }>(
      await page.request.post("/api/dags", {
        data: { name: taskBName, concurrency: 2 },
      }),
    );
    cleanup.push(`/api/dags/${taskB.id}`);
    await json(
      await page.request.post(`/api/dags/${taskB.id}/versions`, {
        data: { definition: taskDefinition() },
      }),
    );

    const role = await json<{ id: number }>(
      await page.request.post("/api/roles", {
        data: { name: roleName, permissions: ["task.view", "task.trigger"] },
      }),
    );
    const emptyRole = await json<{ id: number }>(
      await page.request.post("/api/roles", {
        data: { name: emptyRoleName, permissions: ["task.view"] },
      }),
    );
    cleanup.push(`/api/roles/${emptyRole.id}`);

    const taskAcl = await page.request.put(`/api/dags/${taskA.id}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: alice,
            role_id: role.id,
            effect: "allow",
          },
          {
            subject_type: "team",
            subject_id: String(team.id),
            role_id: role.id,
            effect: "deny",
          },
        ],
      },
    });
    expect(taskAcl.ok(), await taskAcl.text()).toBeTruthy();
    const taskBOnly = await page.request.put(`/api/dags/${taskB.id}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: `e2e-bob-${suffix}`,
            role_id: role.id,
            effect: "allow",
          },
        ],
      },
    });
    expect(taskBOnly.ok(), await taskBOnly.text()).toBeTruthy();
    const folderAcl = await page.request.put(`/api/folders/${folder.id}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: `e2e-carol-${suffix}`,
            role_id: role.id,
            effect: "allow",
          },
          {
            subject_type: "team",
            subject_id: String(team.id),
            role_id: role.id,
            effect: "deny",
          },
        ],
      },
    });
    expect(folderAcl.ok(), await folderAcl.text()).toBeTruthy();

    const billing = await json<{ id: number }>(
      await page.request.post("/api/service-accounts", {
        data: { name: billingName, dag_ids: [taskA.id], role_id: role.id },
      }),
    );
    cleanup.push(`/api/service-accounts/${billing.id}`);
    const etl = await json<{ id: number }>(
      await page.request.post("/api/service-accounts", {
        data: { name: etlName, dag_ids: [taskA.id], role_id: role.id },
      }),
    );
    cleanup.push(`/api/service-accounts/${etl.id}`);

    // Roles API exposes four system roles only and counts API clients in in_use.
    const roles = await json<
      Array<{
        id: number;
        name: string;
        is_system: boolean;
        in_use: number;
        usage_counts: { tasks: number; folders: number; service_accounts: number };
      }>
    >(await page.request.get("/api/roles"));
    expect(
      roles
        .filter((row) => row.is_system)
        .map((row) => row.name)
        .sort(),
    ).toEqual(["Editor", "Operator", "Runner", "Viewer"]);
    expect(roles.some((row) => row.name === "Service Account")).toBe(false);
    const listedRole = roles.find((row) => row.id === role.id);
    expect(listedRole).toBeTruthy();
    expect(listedRole!.usage_counts).toEqual({ tasks: 3, folders: 2, service_accounts: 2 });
    expect(listedRole!.in_use).toBe(7);

    // Non-admin API callers are rejected by the usage endpoint.
    const viewer = await json<{ id: number }>(
      await page.request.post("/api/local-users", {
        data: { username: viewerName, password: "secret123", is_global_admin: false },
      }),
    );
    cleanup.push(`/api/local-users/${viewer.id}`);
    const other = await playwrightRequest.newContext({ baseURL: BASE_URL });
    try {
      const viewerLogin = await other.post("/api/auth/login", {
        data: { username: viewerName, password: "secret123" },
      });
      expect(viewerLogin.ok(), await viewerLogin.text()).toBeTruthy();
      const forbidden = await other.get(`/api/roles/${role.id}/usage`);
      expect(forbidden.status()).toBe(403);
    } finally {
      await other.dispose();
    }

    await page.goto("/admin?tab=roles");
    await expect(page.getByRole("heading", { name: "System and custom roles" })).toBeVisible({
      timeout: 20_000,
    });

    // In use is clickable and opens the read-only usage modal.
    await page.getByLabel("Search roles").fill(roleName);
    const roleRow = page.getByRole("row").filter({ hasText: roleName });
    await expect(roleRow).toBeVisible({ timeout: 20_000 });
    const inUse = roleRow.getByTestId(`role-in-use-${roleName}`);
    await expect(inUse).toHaveText("7");
    await inUse.click();
    const usageDialog = page.getByRole("dialog");
    await expect(
      usageDialog.getByRole("heading", { name: `Role usage · ${roleName}` }),
    ).toBeVisible();

    const tasksSection = usageDialog.getByTestId("role-usage-tasks");
    await expect(tasksSection).toContainText(taskAName);
    await expect(tasksSection).toContainText(taskBName);
    await expect(tasksSection).toContainText(`Folder: ${folderName}`);
    await expect(tasksSection).toContainText(`User: ${alice}`);
    await expect(tasksSection).toContainText(`Team: ${teamName}`);
    await expect(tasksSection).toContainText("Allow");
    await expect(tasksSection).toContainText("Deny");
    const foldersSection = usageDialog.getByTestId("role-usage-folders");
    await expect(foldersSection).toContainText(folderName);
    await expect(foldersSection).toContainText(`Team: ${teamName}`);
    const clientsSection = usageDialog.getByTestId("role-usage-api-clients");
    await expect(clientsSection).toContainText(billingName);
    await expect(clientsSection).toContainText(etlName);
    await expect(clientsSection).toContainText("Enabled");

    const usageSearch = usageDialog.getByLabel("Search role usage");
    await usageSearch.fill(etlName);
    await expect(tasksSection).toContainText("No tasks match this search.");
    await expect(foldersSection).toContainText("No folders match this search.");
    await expect(clientsSection).toContainText(etlName);
    await expect(clientsSection).not.toContainText(billingName);
    await usageSearch.fill("");
    await expect(tasksSection).toContainText(taskAName);
    await usageDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(usageDialog).toBeHidden();

    // The row action menu also offers View usage.
    await roleRow.getByRole("button", { name: `Actions for ${roleName}` }).click();
    await expect(page.getByRole("menuitem", { name: "View usage", exact: true })).toBeVisible();
    await page.getByTestId(`role-view-usage-${roleName}`).click();
    await expect(
      page.getByRole("dialog").getByRole("heading", { name: `Role usage · ${roleName}` }),
    ).toBeVisible();
    await expect(page.getByTestId("role-usage-api-clients")).toContainText(billingName);
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    // Deleting a role bound to API clients returns 409 with names and shows it clearly.
    const conflictDetail = `role is in use by 2 API client(s): ${billingName}, ${etlName}`;
    await roleRow.getByRole("button", { name: `Actions for ${roleName}` }).click();
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const confirmDialog = page.getByRole("dialog");
    await expect(
      confirmDialog.getByRole("heading", { name: `Delete ${roleName}?` }),
    ).toBeVisible();
    await confirmDialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(confirmDialog).toBeHidden();
    await expect(page.getByTestId("role-action-error")).toContainText(conflictDetail);
    await expect(roleRow).toBeVisible();

    // Empty usage state: a freshly created role is not referenced anywhere.
    await page.getByLabel("Search roles").fill(emptyRoleName);
    const emptyRoleRow = page.getByRole("row").filter({ hasText: emptyRoleName });
    await expect(emptyRoleRow).toBeVisible();
    await expect(emptyRoleRow.getByTestId(`role-in-use-${emptyRoleName}`)).toHaveText("0");
    await emptyRoleRow.getByTestId(`role-in-use-${emptyRoleName}`).click();
    const emptyDialog = page.getByRole("dialog");
    await expect(
      emptyDialog.getByRole("heading", { name: `Role usage · ${emptyRoleName}` }),
    ).toBeVisible();
    await expect(emptyDialog.getByTestId("role-usage-tasks")).toContainText(
      "No tasks are using this role.",
    );
    await expect(emptyDialog.getByTestId("role-usage-folders")).toContainText(
      "No folders are using this role.",
    );
    await expect(emptyDialog.getByTestId("role-usage-api-clients")).toContainText(
      "No API clients are using this role.",
    );
    await emptyDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(emptyDialog).toBeHidden();

    // API Clients: table shows Role, create modal defaults to Runner, switching role
    // updates the live permission preview, and editing an existing client changes its role.
    await page.getByRole("tab", { name: "API Clients" }).click();
    await expect(page.getByRole("columnheader", { name: "Role", exact: true })).toBeVisible();
    await page.getByLabel("Search service accounts").fill(billingName);
    const billingRow = page.getByRole("row").filter({ hasText: billingName });
    await expect(billingRow).toBeVisible({ timeout: 20_000 });
    await expect(billingRow.getByTestId(`client-role-${billingName}`)).toHaveText(roleName);

    await page.getByRole("button", { name: "+ Create service account" }).click();
    const createDialog = page.getByRole("dialog");
    await expect(
      createDialog.getByRole("heading", { name: "Create service account" }),
    ).toBeVisible();
    const createRole = createDialog.getByRole("combobox", { name: "Role" });
    await expect(createRole).toContainText("Runner (System)");
    const createPreview = createDialog.getByTestId("role-permission-preview");
    await expect(createPreview).toContainText("Download artifacts");
    await expect(createPreview).toContainText("Run task");
    await createRole.click();
    await page.getByRole("option", { name: roleName, exact: true }).click();
    await expect(createPreview).toContainText("Run task");
    await expect(createPreview).not.toContainText("Download artifacts");
    await createDialog.getByLabel("Service account name").fill(uiClientName);
    await createDialog.getByRole("button", { name: "Create service account", exact: true }).click();
    const secretDialog = page.getByRole("dialog");
    await expect(
      secretDialog.getByRole("heading", { name: `Secret created for ${uiClientName}` }),
    ).toBeVisible();
    await secretDialog.getByRole("button", { name: "I saved it" }).click();
    await expect(secretDialog).toBeHidden();

    const uiAccounts = await json<Array<{ id: number; name: string; role_name: string }>>(
      await page.request.get("/api/service-accounts"),
    );
    const uiAccount = uiAccounts.find((row) => row.name === uiClientName);
    expect(uiAccount).toBeTruthy();
    expect(uiAccount!.role_name).toBe(roleName);
    if (uiAccount) cleanup.push(`/api/service-accounts/${uiAccount.id}`);

    await page.getByLabel("Search service accounts").fill(uiClientName);
    const uiRow = page.getByRole("row").filter({ hasText: uiClientName });
    await expect(uiRow).toBeVisible({ timeout: 20_000 });
    await expect(uiRow.getByTestId(`client-role-${uiClientName}`)).toHaveText(roleName);
    await uiRow.getByRole("button", { name: `Actions for ${uiClientName}` }).click();
    await page.getByRole("menuitem", { name: "Edit tasks", exact: true }).click();
    const editDialog = page.getByRole("dialog");
    await expect(
      editDialog.getByRole("heading", { name: `Edit API client · ${uiClientName}` }),
    ).toBeVisible();
    const editRole = editDialog.getByRole("combobox", { name: "Role" });
    await expect(editRole).toContainText(roleName);
    await editRole.click();
    await page.getByRole("option", { name: "Runner (System)", exact: true }).click();
    const editPreview = editDialog.getByTestId("role-permission-preview");
    await expect(editPreview).toContainText("Download artifacts");
    await editDialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editDialog).toBeHidden();
    await expect(uiRow.getByTestId(`client-role-${uiClientName}`)).toHaveText("Runner");
  } finally {
    const accounts = await page.request.get("/api/service-accounts").catch(() => null);
    if (accounts?.ok()) {
      const rows = (await accounts.json()) as Array<{ id: number; name: string }>;
      for (const row of rows) {
        if (
          row.name === billingName ||
          row.name === etlName ||
          row.name === uiClientName
        ) {
          await page.request.delete(`/api/service-accounts/${row.id}`).catch(() => undefined);
        }
      }
    }
    const rolesResponse = await page.request.get("/api/roles").catch(() => null);
    if (rolesResponse?.ok()) {
      const rows = (await rolesResponse.json()) as Array<{ id: number; name: string }>;
      const createdRole = rows.find((row) => row.name === roleName);
      if (createdRole) {
        await page.request.delete(`/api/roles/${createdRole.id}`).catch(() => undefined);
      }
    }
    for (const url of [...cleanup].reverse()) {
      await page.request.delete(url).catch(() => undefined);
    }
  }
});
