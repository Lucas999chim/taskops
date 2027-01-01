import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function logOut(page: Page) {
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect
    .poll(async () => (await page.context().cookies()).some((cookie) => cookie.name === "session"))
    .toBe(false);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

function definition(command: string, fieldName?: string) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: fieldName
          ? [{ name: fieldName, type: "string", required: false, sensitive: false }]
          : [],
        position: { x: 40, y: 120 },
      },
      {
        id: "write",
        display_name: "Write",
        operator: "bash",
        config: { command },
        position: { x: 340, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "write" }],
    variables: [],
  };
}

async function createTask(page: Page, suffix: string, concurrency = 10) {
  const name = `E2E active version ${suffix}`;
  const created = await json(
    await page.request.post("/api/dags", { data: { name, concurrency } }),
  );
  return { id: created.id as number, name };
}

async function selectWriteNode(page: Page, expectedLabel: string) {
  // Returning to the Design tab reloads the draft after the edit lease is
  // granted; wait for that tenure to settle before selecting the node.
  await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({
    timeout: 20_000,
  });
  const node = page.locator('.react-flow__node[data-id="write"]');
  await node.click();
  await expect(node).toHaveClass(/\bselected\b/);
  const labelField = page
    .locator("#design-inspector .inspector-field")
    .filter({ hasText: "Node label" })
    .locator("input");
  await expect(labelField).toBeVisible();
  await expect(labelField).toHaveValue(expectedLabel);
  return labelField;
}

async function publishVersion(
  page: Page,
  dagId: number,
  body: Record<string, unknown>,
): Promise<{ id: number; version: number; is_active: boolean }> {
  return json(
    await page.request.post(`/api/dags/${dagId}/versions`, { data: body }),
  );
}

async function versionRows(page: Page, dagId: number) {
  return (await json(await page.request.get(`/api/dags/${dagId}/versions`))) as Array<{
    id: number;
    version: number;
    is_active: boolean;
    archived: boolean;
  }>;
}

async function roleId(page: Page, name: string) {
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const row = roles.find((item) => item.name === name);
  expect(row, `role ${name}`).toBeTruthy();
  return row!.id;
}

async function createUser(page: Page, username: string) {
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
}

async function grantTask(page: Page, dagId: number, username: string, roleName: string) {
  const saved = await page.request.put(`/api/dags/${dagId}/acls`, {
    data: {
      entries: [
        {
          subject_type: "user",
          subject_id: username,
          role_id: await roleId(page, roleName),
          effect: "allow",
        },
      ],
    },
  });
  await json(saved);
}

async function latestRun(page: Page, dagId: number) {
  const history = (await json(await page.request.get(`/api/dags/${dagId}/runs`))) as {
    items: Array<{ id: number }>;
  };
  expect(history.items.length).toBeGreaterThan(0);
  const runId = history.items[0].id;
  return (await json(await page.request.get(`/api/runs/${runId}`))) as {
    id: number;
    dag_version_id: number;
    status: string;
  };
}

async function waitForRunCount(page: Page, dagId: number, count: number) {
  await expect
    .poll(async () => {
      const history = (await json(await page.request.get(`/api/dags/${dagId}/runs`))) as {
        items: unknown[];
      };
      return history.items.length;
    })
    .toBe(count);
  return latestRun(page, dagId);
}

test("publish modal chooses active, keeps it on uncheck, and banner can promote", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const task = await createTask(page, `publish-${Date.now()}`);
  await json(
    await page.request.put(`/api/dags/${task.id}/draft`, {
      data: { definition: definition("echo v1") },
    }),
  );

  await page.goto(`/tasks/${task.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.getByRole("button", { name: "Publish version" }).click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Publish v1" })).toBeVisible();
  await expect(dialog.getByText("No active version yet.", { exact: false })).toBeVisible();
  const checkbox = dialog.getByRole("checkbox", {
    name: "Set as active version (used by schedules and runners)",
  });
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeDisabled();
  await dialog.getByRole("button", { name: "Publish v1", exact: true }).click();
  await expect(page.getByText("Published v1", { exact: true })).toBeVisible({ timeout: 20_000 });
  let rows = await versionRows(page, task.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ version: 1, is_active: true, archived: false });

  // Publishing v2 with the checkbox unchecked leaves v1 active.
  const labelField = await selectWriteNode(page, "Write");
  await labelField.fill("Write v2");
  await expect(page.getByText("Unsaved").first()).toBeVisible();
  await page.getByRole("button", { name: "Publish version" }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Publish v2" })).toBeVisible();
  await expect(dialog.getByText(/v1 is the current active version/)).toBeVisible();
  const secondCheckbox = dialog.getByRole("checkbox", {
    name: "Set as active version (used by schedules and runners)",
  });
  await expect(secondCheckbox).toBeChecked();
  await expect(secondCheckbox).toBeEnabled();
  await secondCheckbox.uncheck();
  await dialog.getByRole("button", { name: "Publish v2", exact: true }).click();
  await expect(page.getByText("Published v2", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(
    page.getByText("Published v2 without changing the active version.", { exact: true }),
  ).toBeVisible();
  rows = await versionRows(page, task.id);
  expect(rows.map((row) => [row.version, row.is_active])).toEqual([
    [2, false],
    [1, true],
  ]);

  // Version dropdown labels the active version and the read-only banner can
  // promote the non-active v2 without editing the draft.
  await page.getByRole("combobox", { name: "Version", exact: true }).click();
  await expect(page.getByRole("option", { name: "v1 (Active)", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "v2", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "v2", exact: true }).click();
  await expect(page.getByText("Viewing v2 (Read-only)")).toBeVisible();
  await page.getByRole("button", { name: "Set as active version", exact: true }).click();
  await expect(page.getByText("v2 is now the active version")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Set as active version", exact: true })).toHaveCount(0);
  rows = await versionRows(page, task.id);
  expect(rows.map((row) => [row.version, row.is_active])).toEqual([
    [2, true],
    [1, false],
  ]);
  await page.getByRole("combobox", { name: "Version", exact: true }).click();
  await expect(page.getByRole("option", { name: "v2 (Active)", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "v1", exact: true })).toBeVisible();
});

test("archive is disabled for active versions and works after switching active", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const task = await createTask(page, `archive-${Date.now()}`);
  const v1 = await publishVersion(page, task.id, { definition: definition("echo v1") });
  const v2 = await publishVersion(page, task.id, {
    definition: definition("echo v2"),
    set_active: false,
  });
  expect(v2.is_active).toBe(false);

  // Backend red line: the active version refuses archive with 400.
  const refused = await page.request.post(`/api/dags/${task.id}/versions/${v1.id}/archive`);
  expect(refused.status()).toBe(400);
  expect((await refused.json()).detail).toBe("The active version cannot be archived.");

  await page.goto(`/tasks/${task.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.getByRole("combobox", { name: "Version", exact: true }).click();
  await page.getByRole("option", { name: "v2", exact: true }).click();
  await expect(page.getByText("Viewing v2 (Read-only)")).toBeVisible();
  await page.getByRole("button", { name: "Set as active version", exact: true }).click();
  await expect(page.getByText("v2 is now the active version")).toBeVisible({ timeout: 20_000 });
  // v2 is now active, so it has no Archive action.
  await expect(page.getByRole("button", { name: "Archive", exact: true })).toHaveCount(0);

  // Promote v1 back, then the problematic newer v2 can be archived.
  await page.getByRole("combobox", { name: "Version", exact: true }).click();
  await page.getByRole("option", { name: "v1", exact: true }).click();
  await expect(page.getByText("Viewing v1 (Read-only)")).toBeVisible();
  await page.getByRole("button", { name: "Set as active version", exact: true }).click();
  await expect(page.getByText("v1 is now the active version")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Archive", exact: true })).toHaveCount(0);

  await page.getByRole("combobox", { name: "Version", exact: true }).click();
  await page.getByRole("option", { name: "v2", exact: true }).click();
  await expect(page.getByText("Viewing v2 (Read-only)")).toBeVisible();
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  await expect(page.getByText("Archived v2", { exact: true })).toBeVisible({ timeout: 20_000 });
  const rows = await versionRows(page, task.id);
  expect(rows.map((row) => [row.version, row.is_active, row.archived])).toEqual([
    [2, false, true],
    [1, true, false],
  ]);
});

test("runner sees only the active version badge, both run views trigger active, and API rejects non-active", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = `${Date.now()}-runner`;
  await signIn(page);
  const task = await createTask(page, suffix);
  const v1 = await publishVersion(page, task.id, { definition: definition("echo v1") });
  const v2 = await publishVersion(page, task.id, {
    definition: definition("echo v2"),
    set_active: false,
  });
  const runner = `e2e-active-runner-${suffix}`;
  await createUser(page, runner);
  await grantTask(page, task.id, runner, "Runner");
  await logOut(page);

  await signIn(page, runner, "secret123");
  await page.goto(`/tasks/${task.id}?tab=run`);
  const panel = page.locator('section[aria-label="Run parameters"]');
  await expect(panel.getByTestId("active-version-badge")).toHaveText("Active version · v1");
  await expect(panel.getByRole("combobox", { name: "Version" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Run task" }).click();
  let run = await waitForRunCount(page, task.id, 1);
  expect(run.dag_version_id).toBe(v1.id);

  const denied = await page.request.post(`/api/dags/${task.id}/trigger`, {
    data: { dag_version_id: v2.id },
  });
  expect(denied.status()).toBe(403);
  expect((await denied.json()).detail).toBe(
    "Only admins and editors can run a non-active version.",
  );

  // Tasks list trigger modal: read-only badge, no version dropdown, active run.
  await page.goto("/");
  await page.getByLabel("Search tasks").fill(task.name);
  const row = page.locator("li").filter({ hasText: task.name }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByRole("button", { name: "Run", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Choose a version and run" })).toBeVisible();
  await expect(dialog.getByTestId("active-version-badge")).toHaveText("Active version · v1");
  await expect(dialog.getByRole("combobox", { name: "Version" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  run = await waitForRunCount(page, task.id, 2);
  expect(run.dag_version_id).toBe(v1.id);
});

test("editors and admins default to active and can run older or newer non-active versions", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const suffix = `${Date.now()}-select`;
  await signIn(page);
  const task = await createTask(page, suffix);
  const v1 = await publishVersion(page, task.id, {
    definition: definition("echo v1", "alpha"),
  });
  const v2 = await publishVersion(page, task.id, {
    definition: definition("echo v2", "alpha"),
  });
  const v3 = await publishVersion(page, task.id, {
    definition: definition("echo v3", "beta"),
    set_active: false,
  });
  expect(v2.is_active).toBe(true);
  const editor = `e2e-active-editor-${suffix}`;
  await createUser(page, editor);
  await grantTask(page, task.id, editor, "Editor");
  await logOut(page);

  // Editor on the task Run panel: default active, schema reload, old & new picks.
  await signIn(page, editor, "secret123");
  await page.goto(`/tasks/${task.id}?tab=run`);
  const panel = page.locator('section[aria-label="Run parameters"]');
  let versionSelect = panel.getByRole("combobox", { name: "Version" });
  await expect(versionSelect).toContainText("v2 (Active)");
  await expect(panel.locator("label").filter({ hasText: "alpha" })).toBeVisible();

  await versionSelect.click();
  await page.getByRole("option", { name: "v3", exact: true }).click();
  await expect(panel.locator("label").filter({ hasText: "beta" })).toBeVisible();
  await expect(panel.locator("label").filter({ hasText: "alpha" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Run task" }).click();
  let run = await waitForRunCount(page, task.id, 1);
  expect(run.dag_version_id).toBe(v3.id);

  versionSelect = panel.getByRole("combobox", { name: "Version" });
  await versionSelect.click();
  await page.getByRole("option", { name: "v1", exact: true }).click();
  await expect(panel.locator("label").filter({ hasText: "beta" })).toHaveCount(0);
  await expect(panel.locator("label").filter({ hasText: "alpha" })).toBeVisible();
  await panel.getByRole("button", { name: "Run task" }).click();
  run = await waitForRunCount(page, task.id, 2);
  expect(run.dag_version_id).toBe(v1.id);
  await logOut(page);

  // Admin in the Tasks list trigger modal: default active, can switch to a
  // non-active version and reload its schema.
  await signIn(page);
  await page.goto("/");
  await page.getByLabel("Search tasks").fill(task.name);
  const row = page.locator("li").filter({ hasText: task.name }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByRole("button", { name: "Run", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Choose a version and run" })).toBeVisible();
  const modalSelect = dialog.getByRole("combobox", { name: "Version" });
  await expect(modalSelect).toContainText("v2 (Active)");
  await expect(dialog.locator("label").filter({ hasText: "alpha" })).toBeVisible();
  await modalSelect.click();
  await expect(page.getByRole("option", { name: "v2 (Active)", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "v3", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "v1", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "v3", exact: true }).click();
  await expect(dialog.locator("label").filter({ hasText: "beta" })).toBeVisible();
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  run = await waitForRunCount(page, task.id, 3);
  expect(run.dag_version_id).toBe(v3.id);
});

test("Publish & leave publishes the active version and immediately syncs the Run tab", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const task = await createTask(page, `leave-${Date.now()}`);
  await json(
    await page.request.put(`/api/dags/${task.id}/draft`, {
      data: { definition: definition("echo leave", "alpha") },
    }),
  );

  // Start on the Run tab so TaskRunPanel is already mounted and shows the
  // unpublished state before Design is opened and edited.
  await page.goto(`/tasks/${task.id}?tab=run`);
  const panel = page.locator('section[aria-label="Run parameters"]');
  await expect(panel.getByText("No published version yet")).toBeVisible({ timeout: 20_000 });

  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  let labelField = await selectWriteNode(page, "Write");
  await labelField.fill("Write edited");
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Publish & leave", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}\\?tab=run$`));

  // First publish stays active by default and the Run panel picks it up.
  let versionSelect = panel.getByRole("combobox", { name: "Version" });
  await expect(versionSelect).toContainText("v1 (Active)", { timeout: 20_000 });
  await expect(panel.locator("label").filter({ hasText: "alpha" })).toBeVisible();
  await expect
    .poll(async () => (await versionRows(page, task.id)).length, { timeout: 20_000 })
    .toBe(1);
  let rows = await versionRows(page, task.id);
  expect(rows.map((row) => [row.version, row.is_active])).toEqual([[1, true]]);

  // Edit again and publish v2 while the same Run panel stays mounted.
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  labelField = await selectWriteNode(page, "Write edited");
  await labelField.fill("Write edited v2");
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Publish & leave", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}\\?tab=run$`));

  // The Run panel refreshes immediately: v2 is listed and selected as active.
  versionSelect = panel.getByRole("combobox", { name: "Version" });
  await expect(versionSelect).toContainText("v2 (Active)", { timeout: 20_000 });
  await expect(panel.locator("label").filter({ hasText: "alpha" })).toBeVisible();
  await versionSelect.click();
  await expect(page.getByRole("option", { name: "v2 (Active)", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "v1", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  rows = await versionRows(page, task.id);
  expect(rows.map((row) => [row.version, row.is_active])).toEqual([
    [2, true],
    [1, false],
  ]);
});

test("Publish preview matches the created version after an unpublished debug snapshot", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const task = await createTask(page, `preview-${Date.now()}`);
  await json(
    await page.request.put(`/api/dags/${task.id}/draft`, {
      data: { definition: definition("echo draft") },
    }),
  );
  await page.goto(`/tasks/${task.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);

  // A debug run without dag_version_id stores an unpublished snapshot at v1.
  const debugged = await json(
    await page.request.post(`/api/dags/${task.id}/debug`, {
      data: { definition: definition("echo debug") },
    }),
  );
  expect(debugged.id).toBeGreaterThan(0);
  const detail = await json(await page.request.get(`/api/dags/${task.id}`));
  expect(detail.next_version).toBe(2);

  await page.getByRole("button", { name: "Publish version" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Publish v2" })).toBeVisible();
  await dialog.getByRole("button", { name: "Publish v2", exact: true }).click();
  await expect(page.getByText("Published v2", { exact: true })).toBeVisible({ timeout: 20_000 });
  const rows = await versionRows(page, task.id);
  expect(rows.map((row) => [row.version, row.is_active])).toEqual([[2, true]]);
});
