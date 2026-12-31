import { expect, request as playwrightRequest, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

test("unified users list shows source, login times and the enabled switch", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const username = `e2e-dir-${suffix}`;
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
  // A real login records first/last login without changing this admin session.
  const other = await playwrightRequest.newContext({
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123",
  });
  try {
    await json(
      await other.post("/api/auth/login", {
        data: { username, password: "secret123" },
      }),
    );
  } finally {
    await other.dispose();
  }

  await page.goto("/admin?tab=users");
  await page.getByLabel("Search users").fill(username);
  const row = page.getByRole("row").filter({ hasText: username });
  await expect(row).toContainText("Local");
  await expect(row).not.toContainText("—");
  const enabled = row.getByRole("switch", { name: `Enabled for ${username}` });
  await expect(enabled).toHaveAttribute("aria-checked", "true");
  await enabled.click();
  await expect(enabled).toHaveAttribute("aria-checked", "false");

  const blocked = await page.request.post("/api/auth/login", {
    data: { username, password: "secret123" },
  });
  expect(blocked.status()).toBe(403);
  expect((await blocked.json()).detail).toBe("account disabled");

  await enabled.click();
  await expect(enabled).toHaveAttribute("aria-checked", "true");
});

test("ACL picker only offers enabled users from the directory", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const known = `e2e-acl-${suffix}`;
  const disabled = `e2e-acl-off-${suffix}`;
  for (const username of [known, disabled]) {
    await json(
      await page.request.post("/api/local-users", {
        data: { username, password: "secret123", is_global_admin: false },
      }),
    );
  }
  await json(
    await page.request.patch(`/api/users/${disabled}`, { data: { is_active: false } }),
  );
  const task = await json(
    await page.request.post("/api/dags", { data: { name: `E2E acl picker ${suffix}` } }),
  );
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("button", { name: "Access" }).click();
  const picker = page.getByRole("combobox", { name: "ACL username" });
  await expect(picker).toBeVisible();

  await picker.click();
  await expect(page.getByRole("option", { name: known, exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: disabled, exact: true })).toHaveCount(0);

  // Typing filters the list but can never create a free-text subject.
  await picker.fill(`ldap-unseen-${suffix}`);
  await expect(page.getByText("No matches")).toBeVisible();
  await expect(
    page.getByRole("option", { name: `ldap-unseen-${suffix}`, exact: true }),
  ).toHaveCount(0);

  await picker.fill("");
  await chooseSelect(picker, known);
  await expect(picker).toHaveValue(known);
});

test("create local user modal assigns the selected teams", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const username = `e2e-created-${suffix}`;
  const teamName = `E2E created team ${suffix}`;
  const team = await json(
    await page.request.post("/api/teams", { data: { name: teamName } }),
  );

  await page.goto("/admin?tab=users");
  await expect(page.getByRole("button", { name: "+ Add user" })).toBeVisible();
  await page.getByRole("button", { name: "+ Add user" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add user" })).toBeVisible();
  await dialog.getByRole("button", { name: "Local user", exact: true }).click();
  await expect(dialog.getByLabel("LDAP username")).toHaveCount(0);
  await dialog.getByLabel("Local username").fill(username);
  await dialog.getByLabel("Local password").fill("secret123");
  await chooseSelect(dialog.getByLabel("Teams"), teamName);
  await dialog.getByText("Account level").click();
  await dialog.getByRole("button", { name: "Create user" }).click();
  await expect(dialog).toBeHidden();

  await page.getByLabel("Search users").fill(username);
  await expect(page.getByRole("row").filter({ hasText: username })).toBeVisible();
  const teams = (await json(await page.request.get("/api/teams"))) as Array<{
    id: number;
    members: Array<{ username: string }>;
  }>;
  const created = teams.find((row) => row.id === team.id);
  expect(created?.members.some((member) => member.username === username)).toBe(true);
});

test("API client tasks can be edited after creation", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const task = await json(
    await page.request.post("/api/dags", { data: { name: `E2E client task ${suffix}` } }),
  );
  await json(
    await page.request.post(`/api/dags/${task.id}/versions`, {
      data: {
        definition: {
          nodes: [
            {
              id: "n",
              display_name: "n",
              operator: "bash",
              config: { command: "true" },
            },
          ],
          edges: [],
        },
      },
    }),
  );
  const account = await json(
    await page.request.post("/api/service-accounts", {
      data: { name: `E2E client ${suffix}`, dag_ids: [] },
    }),
  );

  await page.goto("/admin?tab=api");
  await page.getByLabel("Search service accounts").fill(account.name);
  const row = page.getByRole("row").filter({ hasText: account.name });
  await row.getByRole("button", { name: `Actions for ${account.name}` }).click();
  await page.getByRole("menuitem", { name: "Edit tasks", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Edit API client · ${account.name}` })).toBeVisible();
  await dialog.getByLabel("Search tasks").fill(task.name);
  await dialog.getByRole("checkbox", { name: task.name, exact: true }).check();
  await expect(dialog.getByText("1 selected")).toBeVisible();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(row).toContainText("1 task");
});

test("role Save stays disabled until permissions change", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const roleName = `E2E role ${suffix}`;
  await json(
    await page.request.post("/api/roles", {
      data: { name: roleName, permissions: ["task.view"] },
    }),
  );

  await page.goto("/admin?tab=roles");
  await page.getByLabel("Search roles").fill(roleName);
  const row = page.getByRole("row").filter({ hasText: roleName });
  const openMenu = async () => {
    await row.getByRole("button", { name: `Actions for ${roleName}` }).click();
  };
  await openMenu();
  await expect(page.getByRole("menuitem", { name: "Save", exact: true })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await row.getByRole("checkbox", { name: "Run task" }).check();
  await openMenu();
  const save = page.getByRole("menuitem", { name: "Save", exact: true });
  await expect(save).not.toHaveAttribute("aria-disabled", "true");
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Role updated" })).toBeVisible();
  await openMenu();
  await expect(page.getByRole("menuitem", { name: "Save", exact: true })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
});

test("team members stay bounded and expand on demand", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const team = await json(
    await page.request.post("/api/teams", { data: { name: `E2E large team ${suffix}` } }),
  );
  for (let index = 0; index < 7; index += 1) {
    await json(
      await page.request.post(`/api/teams/${team.id}/members`, {
        data: { username: `e2e-member-${suffix}-${index}` },
      }),
    );
  }

  await page.goto("/admin?tab=teams");
  await page.getByLabel("Search teams").fill(team.name);
  const row = page.getByRole("row").filter({ hasText: team.name });
  await expect(row.getByText(`e2e-member-${suffix}-0`)).toBeVisible();
  await expect(row.getByText(`e2e-member-${suffix}-2`)).toBeVisible();
  await expect(row.getByText(`e2e-member-${suffix}-6`)).toHaveCount(0);
  await expect(row.getByText("+4 more")).toBeVisible();
  await row.getByRole("button", { name: `Actions for ${team.name}` }).click();
  await page.getByRole("menuitem", { name: "Manage members", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Manage members · ${team.name}` })).toBeVisible();
  await expect(dialog.getByText(`e2e-member-${suffix}-6`)).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});
