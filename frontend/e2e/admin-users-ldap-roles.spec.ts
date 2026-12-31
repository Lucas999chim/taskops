import { expect, request as playwrightRequest, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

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

test("admin users merge LDAP allowlist, refine API clients, and manage system roles", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const localUsername = `e2e-local-conflict-${suffix}`;
  const ldapUsername = `e2e-ldap-pending-${suffix}`;
  const longUsername = `e2e-long-${suffix}-${"department-".repeat(7)}operator`;
  const clientName = `E2E access client ${suffix}`;
  const cleanup: string[] = [];

  try {
    const local = await json<{ id: number }>(
      await page.request.post("/api/local-users", {
        data: { username: localUsername, password: "secret123", is_global_admin: false },
      }),
    );
    cleanup.push(`/api/local-users/${local.id}`);
    const longUser = await json<{ id: number }>(
      await page.request.post("/api/local-users", {
        data: { username: longUsername, password: "secret123", is_global_admin: false },
      }),
    );
    cleanup.push(`/api/local-users/${longUser.id}`);
    const other = await playwrightRequest.newContext({
      baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123",
    });
    try {
      await json(
        await other.post("/api/auth/login", {
          data: { username: longUsername, password: "secret123" },
        }),
      );
    } finally {
      await other.dispose();
    }

    // Users merges LDAP allowlist: no standalone section, local/LDAP conflicts, pending badge, remove confirmation.
    await page.goto("/admin?tab=users");
    await expect(page.getByRole("heading", { name: "Users directory" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "LDAP Allowlist" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: /LDAP Allowlist/i })).toHaveCount(0);

    await page.getByRole("button", { name: "+ Add user" }).click();
    const allowDialog = page.getByRole("dialog");
    await expect(allowDialog.getByRole("heading", { name: "Add user" })).toBeVisible();
    await expect(allowDialog.getByRole("button", { name: "LDAP user", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await allowDialog.getByLabel("LDAP username").fill(localUsername);
    await allowDialog.getByRole("button", { name: "Allow user", exact: true }).click();
    await expect(page.locator("[data-toast-container]")).toContainText(
      "username is already used by a local account",
    );
    await allowDialog.getByLabel("LDAP username").fill(ldapUsername);
    await allowDialog.getByRole("button", { name: "Allow user", exact: true }).click();
    await expect(allowDialog).toBeHidden();

    await page.getByLabel("Search users").fill(ldapUsername);
    const pendingRow = page.getByRole("row").filter({ hasText: ldapUsername });
    await expect(pendingRow).toBeVisible();
    await expect(pendingRow).toContainText("LDAP");
    await expect(pendingRow).toContainText("Pending");
    const conflict = await page.request.post("/api/local-users", {
      data: { username: ldapUsername, password: "secret123", is_global_admin: false },
    });
    expect(conflict.status()).toBe(409);

    await pendingRow.getByRole("button", { name: `Actions for ${ldapUsername}` }).click();
    await page.getByRole("menuitem", { name: "Remove from allowlist", exact: true }).click();
    const removeDialog = page.getByRole("dialog");
    await expect(
      removeDialog.getByRole("heading", { name: `Remove ${ldapUsername} from the allowlist?` }),
    ).toBeVisible();
    await removeDialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(pendingRow).toHaveCount(0);

    // Users table keeps timestamps on one line, truncates long usernames, and renames Access to Admin.
    await page.getByLabel("Search users").fill(longUsername);
    const longRow = page.getByRole("row").filter({ hasText: longUsername });
    await expect(longRow).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("columnheader", { name: "Admin", exact: true })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Access", exact: true })).toHaveCount(0);
    const firstLogin = longRow.locator("td").nth(3).locator("span").first();
    const lastLogin = longRow.locator("td").nth(4).locator("span").first();
    expect(await firstLogin.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe("nowrap");
    expect(await lastLogin.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe("nowrap");
    const usernameSpan = longRow.locator("td").first().locator("span.truncate").first();
    expect(
      await usernameSpan.evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
    await usernameSpan.hover();
    await expect(page.getByRole("tooltip")).toContainText(longUsername);

    // API Clients: fixed-height searchable task picker, compact badge, secret modal without Client ID, copy button.
    const tasks: Array<{ id: number; versionId: number; name: string }> = [];
    for (let index = 1; index <= 22; index += 1) {
      const label = index.toString().padStart(2, "0");
      const name = `E2E Access ${suffix} Task ${label}`;
      const created = await json<{ id: number }>(
        await page.request.post("/api/dags", { data: { name } }),
      );
      cleanup.push(`/api/dags/${created.id}`);
      const version = await json<{ id: number }>(
        await page.request.post(`/api/dags/${created.id}/versions`, {
          data: { definition: taskDefinition() },
        }),
      );
      tasks.push({ id: created.id, versionId: version.id, name });
    }

    const dagRows = await json<Array<{ id: number; published: boolean }>>(
      await page.request.get("/api/dags"),
    );
    const publishedTaskCount = dagRows.filter((row) => row.published).length;
    expect(publishedTaskCount).toBeGreaterThanOrEqual(22);

    await page.getByRole("tab", { name: "API Clients" }).click();
    await page.getByRole("button", { name: "+ Create service account" }).click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByLabel("Service account name").fill(clientName);
    const list = createDialog.getByTestId("task-access-list");
    await expect(list).toBeVisible();
    await expect
      .poll(() => createDialog.evaluate((element) => element.getAnimations().length))
      .toBe(0);
    await expect
      .poll(async () => Math.round((await list.boundingBox())?.height ?? 0))
      .toBeGreaterThanOrEqual(240);
    const listBox = await list.boundingBox();
    expect(listBox).not.toBeNull();
    expect(listBox!.height).toBeGreaterThanOrEqual(240);
    expect(listBox!.height).toBeLessThanOrEqual(270);
    const beforeHeight = listBox!.height;
    const listMetrics = await list.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    expect(listMetrics.overflowY).toBe("auto");
    expect(listMetrics.scrollHeight).toBeGreaterThan(listMetrics.clientHeight);

    await createDialog.getByRole("button", { name: "Select all", exact: true }).click();
    await expect(createDialog.getByText(`${publishedTaskCount} selected`)).toBeVisible();
    const afterBox = await list.boundingBox();
    expect(afterBox).not.toBeNull();
    expect(Math.abs(afterBox!.height - beforeHeight)).toBeLessThanOrEqual(1);

    await createDialog.getByLabel("Search tasks").fill(`E2E Access ${suffix} Task 22`);
    await expect(createDialog.getByRole("checkbox", { name: tasks[21].name, exact: true })).toBeVisible();
    await createDialog.getByLabel("Search tasks").fill(`E2E Access ${suffix} Task 01`);
    await expect(createDialog.getByRole("checkbox", { name: tasks[0].name, exact: true })).toBeVisible();
    await createDialog.getByLabel("Search tasks").fill("");
    await createDialog.getByRole("button", { name: "Create service account", exact: true }).click();

    const secretDialog = page.getByRole("dialog");
    await expect(
      secretDialog.getByRole("heading", { name: `Secret created for ${clientName}` }),
    ).toBeVisible();
    await expect(secretDialog.getByText("Client ID", { exact: true })).toHaveCount(0);
    await expect(secretDialog.getByText("Client secret", { exact: true })).toBeVisible();
    await expect(secretDialog.getByRole("button", { name: "Copy Client secret" })).toBeVisible();
    await secretDialog.getByRole("button", { name: "I saved it" }).click();
    await expect(secretDialog).toBeHidden();

    const accounts = await json<Array<{ id: number; name: string }>>(
      await page.request.get("/api/service-accounts"),
    );
    const account = accounts.find((row) => row.name === clientName);
    expect(account).toBeTruthy();
    if (account) cleanup.push(`/api/service-accounts/${account.id}`);

    await page.getByLabel("Search service accounts").fill(clientName);
    const clientRow = page.getByRole("row").filter({ hasText: clientName });
    await expect(clientRow).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Tasks Access", exact: true })).toBeVisible();
    await expect(clientRow).toContainText(`${publishedTaskCount} tasks`);
    await expect(clientRow).toContainText("Runner");
    await clientRow
      .getByRole("button", { name: `Copy Client ID for ${clientName}` })
      .click();
    await expect(page.locator("[data-toast-container]")).toContainText("Client ID copied");

    // Roles: only four system roles remain; edit, reset (with audit), and no Delete for system roles.
    const rolesBefore = await json<
      Array<{ id: number; name: string; is_system: boolean; permissions: string[] }>
    >(await page.request.get("/api/roles"));
    expect(
      rolesBefore
        .filter((row) => row.is_system)
        .map((row) => row.name)
        .sort(),
    ).toEqual(["Editor", "Operator", "Runner", "Viewer"]);
    expect(rolesBefore.some((row) => row.name === "Service Account")).toBe(false);

    await page.getByRole("tab", { name: "Roles" }).click();
    await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Runs", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toContainText("(7)");
    await expect(page.getByRole("tab", { name: "Runs", exact: true })).toContainText("(7)");
    await page.getByLabel("Search roles").fill("Runner");
    const runnerRow = page.getByRole("row").filter({ hasText: /^Runner/ });
    await expect(runnerRow).toBeVisible({ timeout: 20_000 });
    await expect(runnerRow).toContainText("System");
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    const technicalLogs = runnerRow.getByRole("checkbox", { name: "View technical logs" });
    await expect(technicalLogs).toBeEnabled();
    await technicalLogs.check();
    await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
    await page.getByTestId("role-save-Runner").click();
    await expect(runnerRow).toContainText("Customized");
    await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
    await expect(page.getByRole("menuitem", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "View usage", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Reset", exact: true })).toBeVisible();
    await page.getByTestId("role-reset-Runner").click();
    const resetDialog = page.getByRole("dialog");
    await expect(
      resetDialog.getByRole("heading", { name: "Reset Runner to default permissions?" }),
    ).toBeVisible();
    await resetDialog.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(resetDialog).toBeHidden();
    await expect(runnerRow.getByText("Customized", { exact: true })).toHaveCount(0);

    const runnerRole = rolesBefore.find((row) => row.name === "Runner");
    expect(runnerRole).toBeTruthy();
    const audits = await json<{ items: Array<{ resource_id: string }> }>(
      await page.request.get("/api/audits?action=role_reset&limit=50"),
    );
    expect(audits.items.some((row) => row.resource_id === String(runnerRole!.id))).toBe(true);
  } finally {
    // Always restore the customized system role before removing fixtures.
    const rolesResponse = await page.request.get("/api/roles").catch(() => null);
    if (rolesResponse?.ok()) {
      const roles = (await rolesResponse.json()) as Array<{
        id: number;
        name: string;
        is_system: boolean;
        is_customized: boolean;
      }>;
      const customized = roles.find(
        (row) => row.is_system && row.name === "Runner" && row.is_customized,
      );
      if (customized) {
        await page.request.post(`/api/roles/${customized.id}/reset`).catch(() => undefined);
      }
    }
    const whitelistResponse = await page.request.get("/api/login-whitelist").catch(() => null);
    if (whitelistResponse?.ok()) {
      const entries = (await whitelistResponse.json()) as Array<{ id: number; username: string }>;
      for (const entry of entries) {
        if (entry.username === ldapUsername) {
          await page.request.delete(`/api/login-whitelist/${entry.id}`).catch(() => undefined);
        }
      }
    }
    for (const url of [...cleanup].reverse()) {
      await page.request.delete(url).catch(() => undefined);
    }
  }
});
