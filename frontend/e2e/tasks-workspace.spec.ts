import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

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

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

function workspaceDefinition(output: string) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [{ name: "greeting", type: "string", required: true }],
        position: { x: 40, y: 120 },
      },
      {
        id: "say",
        display_name: "say-hi",
        operator: "bash",
        config: { command: `echo ${output}` },
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "say" }],
  };
}

async function seedTask(page: Page, suffix: string, folderId?: number) {
  const name = `E2E workspace task ${suffix}`;
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name, concurrency: 4, ...(folderId ? { folder_id: folderId } : {}) },
    }),
  );
  await json(
    await page.request.post(`/api/dags/${created.id}/versions`, {
      data: { definition: workspaceDefinition(`hello-workspace-${suffix}`) },
    }),
  );
  return { dagId: created.id as number, name };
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

async function grantTask(page: Page, dagId: number, username: string, roleName: string) {
  const current = (await json(await page.request.get(`/api/dags/${dagId}/acls`))) as {
    entries: Array<Record<string, unknown>>;
  };
  const saved = await page.request.put(`/api/dags/${dagId}/acls`, {
    data: {
      entries: [
        ...current.entries.map((entry) => ({
          subject_type: entry.subject_type,
          subject_id: entry.subject_id,
          role_id: entry.role_id,
          effect: entry.effect,
        })),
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

async function createUser(page: Page, username: string) {
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
}

async function waitForRun(page: Page, runId: number, want: string) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const body = (await json(await page.request.get(`/api/runs/${runId}`))) as {
      status: string;
    };
    if (body.status === want) return;
    if (body.status === "failed" || body.status === "cancelled") {
      throw new Error(`run ${runId} ended ${body.status}, wanted ${want}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`run ${runId} did not reach ${want}`);
}

test("workspace runs inline parameters and streams segmented node logs", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const task = await seedTask(page, suffix);

  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await page.getByRole("link", { name: task.name }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.dagId}$`));
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");

  // A required input blocks the run before any request leaves the page.
  const greeting = page.locator("label").filter({ hasText: "greeting" }).locator("input");
  await expect(greeting).toBeVisible();
  await page.getByRole("button", { name: "Run task" }).click();
  await expect(page.getByText("Required").first()).toBeVisible();

  await greeting.fill("hello-e2e-input");
  await page.getByRole("button", { name: "Run task" }).click();

  await expect(page.getByText(/^Run #\d+$/)).toBeVisible({ timeout: 20_000 });
  const runLabel = (await page.getByText(/^Run #\d+$/).first().textContent()) ?? "";
  const runId = Number.parseInt(runLabel.replace("Run #", ""), 10);
  expect(runId).toBeGreaterThan(0);
  await waitForRun(page, runId, "success");

  await expect(page.getByRole("link", { name: "Open DAG view" })).toBeVisible();
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(page.locator(".attempt-log").last()).toContainText(
    `hello-workspace-${suffix}`,
    { timeout: 30_000 },
  );
  await expect(page.getByRole("button", { name: /\[bash\] say-hi/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /\[start\] Start/ })).toBeVisible();

  // Segments collapse and expand, singly and together.
  await page.getByRole("button", { name: "Collapse all" }).click();
  await expect(page.getByRole("button", { name: /say-hi/ })).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: /say-hi/ }).click();
  await expect(page.getByRole("button", { name: /say-hi/ })).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Expand all" }).click();

  // Node filter narrows the console to one segment.
  await chooseSelect(page.getByLabel("Node filter"), "say");
  await expect(page.getByRole("button", { name: /\[bash\] say-hi/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /\[start\] Start/ })).toHaveCount(0);
  await chooseSelect(page.getByLabel("Node filter"), "all");

  // The explorer collapses to an icon rail and comes back.
  await page.getByRole("button", { name: "Collapse explorer" }).click();
  await expect(page.getByRole("button", { name: "Expand explorer" })).toBeVisible();
  await page.getByRole("button", { name: "Expand explorer" }).click();
  await expect(page.getByRole("link", { name: task.name })).toBeVisible();

  // History keeps the same run and can reopen it in the Run tab.
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByRole("row", { name: new RegExp(`#${runId}`) })).toBeVisible();
  await page.getByRole("button", { name: "View logs" }).first().click();
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");

  expect(errors).toEqual([]);
});

test("explorer groups tasks by folder and opens the folder view", async ({ page }) => {
  test.setTimeout(90_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}-folder`;
  const folder = (await json(
    await page.request.post("/api/folders", { data: { name: `E2E ws folder ${suffix}` } }),
  )) as { id: number; name: string };
  const task = await seedTask(page, suffix, folder.id);

  await page.goto("/tasks");
  const taskLink = page.getByRole("link", { name: task.name });
  await expect(taskLink).toBeVisible();

  await page.getByRole("button", { name: `Collapse ${folder.name}` }).click();
  await expect(taskLink).toHaveCount(0);
  await page.getByRole("button", { name: `Expand ${folder.name}` }).click();
  await expect(taskLink).toBeVisible();

  await page.getByRole("button", { name: `Open folder ${folder.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks\\?folder=${folder.id}$`));
  await expect(page.getByRole("heading", { name: folder.name })).toBeVisible();
  await expect(page.getByRole("button", { name: "New task", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: task.name, exact: true }).last()).toBeVisible();

  await page.getByRole("link", { name: task.name, exact: true }).last().click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.dagId}$`));

  expect(errors).toEqual([]);
});

test("explorer resizes within bounds, persists, and opens as a mobile drawer", async ({ page }) => {
  test.setTimeout(90_000);
  const errors = watchErrors(page);
  await signIn(page);
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();

  const explorer = page.locator('aside[aria-label="Task explorer"]');
  await expect(explorer).toBeVisible();
  const handle = page.getByRole("separator", { name: "Resize explorer" });
  await expect(handle).toHaveAttribute("aria-valuenow", "260");

  // Arrow keys resize by 16px and the width survives a reload.
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "308");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await expect(page.getByRole("separator", { name: "Resize explorer" })).toHaveAttribute(
    "aria-valuenow",
    "308",
  );

  // The advertised maximum follows the same 32vw cap as drag and End key.
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(handle).toHaveAttribute("aria-valuemax", "288");
  await expect(handle).toHaveAttribute("aria-valuenow", "288");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(handle).toHaveAttribute("aria-valuemax", "360");

  // Double-click resets to the 260px default.
  await page.getByRole("separator", { name: "Resize explorer" }).dblclick();
  await expect(page.getByRole("separator", { name: "Resize explorer" })).toHaveAttribute(
    "aria-valuenow",
    "260",
  );

  // Collapse leaves only the compact rail.
  await page.getByRole("button", { name: "Collapse explorer" }).click();
  await expect(page.getByRole("button", { name: "Expand explorer" })).toBeVisible();
  await expect(page.locator('aside[aria-label="Task explorer"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Expand explorer" }).click();
  await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();

  // Narrow viewports get a slide-over drawer with a backdrop.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Expand explorer" })).toBeVisible();
  await page.getByRole("button", { name: "Expand explorer" }).click();
  await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();
  await page.getByRole("button", { name: "Collapse explorer" }).click();
  await expect(page.locator('aside[aria-label="Task explorer"]')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("Design tab is hidden from Viewer and Runner but shown to Editor", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-roles`;
  const task = await seedTask(page, suffix);
  const viewer = `e2e-ws-viewer-${suffix}`;
  const runner = `e2e-ws-runner-${suffix}`;
  const editor = `e2e-ws-editor-${suffix}`;
  for (const username of [viewer, runner, editor]) {
    await createUser(page, username);
  }
  await grantTask(page, task.dagId, viewer, "Viewer");
  await grantTask(page, task.dagId, runner, "Runner");
  await grantTask(page, task.dagId, editor, "Editor");

  for (const [username, canRun] of [
    [viewer, false],
    [runner, true],
  ] as const) {
    await logOut(page);
    await signIn(page, username, "secret123");
    await page.goto(`/tasks/${task.dagId}`);
    await expect(page.getByRole("heading", { name: task.name })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Design" })).toHaveCount(0);
    const runButton = page.getByRole("button", { name: "Run task" });
    if (canRun) await expect(runButton).toBeEnabled();
    else await expect(runButton).toBeDisabled();
  }

  await logOut(page);
  await signIn(page, editor, "secret123");
  await page.goto(`/tasks/${task.dagId}`);
  await expect(page.getByRole("tab", { name: "Design" })).toBeVisible();
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.dagId}\\?tab=design$`));
  await expect(page.locator(".react-flow")).toBeVisible({ timeout: 30_000 });
});

test("workspace keeps the light and dark themes readable without console errors", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors = watchErrors(page);
  await signIn(page);
  const task = await seedTask(page, `${Date.now()}-theme`);

  await page.goto(`/tasks/${task.dagId}`);
  await expect(page.getByRole("heading", { name: task.name })).toBeVisible();
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByRole("tab", { name: "Run" })).toBeVisible();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Formal runs for this task", { exact: false })).toBeVisible();

  expect(errors).toEqual([]);
});
