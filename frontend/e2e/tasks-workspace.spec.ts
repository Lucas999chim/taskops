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
        })),
        {
          subject_type: "user",
          subject_id: username,
          role_id: await roleId(page, roleName),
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
  await expect
    .poll(
      async () => {
        const body = (await json(await page.request.get(`/api/runs/${runId}`))) as {
          status: string;
        };
        if (
          want !== "failed" &&
          want !== "cancelled" &&
          (body.status === "failed" || body.status === "cancelled")
        ) {
          throw new Error(`run ${runId} ended ${body.status}, wanted ${want}`);
        }
        return body.status;
      },
      { timeout: 45_000 },
    )
    .toBe(want);
}

async function triggerAndWait(
  page: Page,
  dagId: number,
  want: string,
  inputs: Record<string, unknown> = {},
): Promise<number> {
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { inputs },
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await waitForRun(page, runId, want);
  return runId;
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

  await expect(page.getByText(/^Run \d+$/)).toBeVisible({ timeout: 20_000 });
  const runLabel = (await page.getByText(/^Run \d+$/).first().textContent()) ?? "";
  const runId = Number.parseInt(runLabel.replace("Run ", ""), 10);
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

  // History opens the run directly on the run detail page with all logs.
  await page.getByRole("tab", { name: "History" }).click();
  await expect(
    page
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: String(runId), exact: true }) }),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Actions for run / }).first().click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
  await expect(page.getByRole("region", { name: "Run log console" })).toBeVisible();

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
  await expect(page.getByTestId("explorer-new-menu-trigger")).toBeVisible();
  await expect(page.getByRole("button", { name: "New task", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Import JSON", exact: true })).toHaveCount(0);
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
    await expect(page.getByRole("button", { name: "Task settings" })).toHaveCount(0);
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
  await expect(page.getByRole("button", { name: "Task settings" })).toBeVisible({
    timeout: 20_000,
  });
});

async function dragTaskToFolder(page: Page, taskId: number, folderKey: string) {
  await page.evaluate((id) => {
    const source = document.querySelector<HTMLElement>(`[data-task-id="${id}"]`);
    if (!source) throw new Error(`task ${id} is not in the explorer`);
    const dataTransfer = new DataTransfer();
    (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag = dataTransfer;
    source.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
    );
  }, taskId);
  await page.evaluate((key) => {
    const dataTransfer = (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag;
    const target = document.querySelector<HTMLElement>(`[data-drop-folder="${key}"]`);
    if (!dataTransfer || !target) throw new Error(`drop target ${key} is not available`);
    for (const type of ["dragenter", "dragover"]) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  }, folderKey);
  await expect(page.locator(`[data-drop-folder="${folderKey}"]`)).toHaveClass(/ring-primary/);
  await page.evaluate((key) => {
    const dataTransfer = (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag;
    const target = document.querySelector<HTMLElement>(`[data-drop-folder="${key}"]`);
    if (!dataTransfer || !target) throw new Error(`drop target ${key} is not available`);
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, folderKey);
  await page.evaluate((id) => {
    const dataTransfer = (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag;
    const source = document.querySelector<HTMLElement>(`[data-task-id="${id}"]`);
    source?.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }),
    );
  }, taskId);
}

test("dragging a task to another folder updates the header badge immediately", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}-move`;
  const from = (await json(
    await page.request.post("/api/folders", { data: { name: `E2E move from ${suffix}` } }),
  )) as { id: number; name: string };
  const to = (await json(
    await page.request.post("/api/folders", { data: { name: `E2E move to ${suffix}` } }),
  )) as { id: number; name: string };
  const task = await seedTask(page, suffix, from.id);

  await page.goto(`/tasks/${task.dagId}`);
  await expect(page.getByTestId("task-folder-badge")).toHaveText(from.name);
  await expect(page.locator(`[data-task-id="${task.dagId}"]`)).toBeVisible();

  await dragTaskToFolder(page, task.dagId, String(to.id));

  // The header reads detail.folder_name, so this must change without a reload.
  await expect(page.getByTestId("task-folder-badge")).toHaveText(to.name, { timeout: 10_000 });
  // The badge is optimistic; poll until the PATCH has persisted the move.
  await expect
    .poll(
      async () => {
        const saved = (await json(await page.request.get(`/api/dags/${task.dagId}`))) as {
          folder_id: number | null;
        };
        return saved.folder_id;
      },
      { timeout: 10_000 },
    )
    .toBe(to.id);

  expect(errors).toEqual([]);
});

test("switching tasks clears the previous run log from the console", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}-switch`;
  const first = await seedTask(page, `${suffix}-a`);
  const second = await seedTask(page, `${suffix}-b`);

  // Task A: run from its Run tab and stream the log for this task only.
  await page.goto(`/tasks/${first.dagId}`);
  await expect(page.getByRole("heading", { name: first.name })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  const firstGreeting = page.locator("label").filter({ hasText: "greeting" }).locator("input");
  await firstGreeting.fill("first");
  await page.getByRole("button", { name: "Run task" }).click();
  await expect(page.getByText(/^Run \d+$/).first()).toBeVisible({ timeout: 20_000 });
  const firstRunLabel = (await page.getByText(/^Run \d+$/).first().textContent()) ?? "";
  const firstRun = Number.parseInt(firstRunLabel.replace("Run ", ""), 10);
  expect(firstRun).toBeGreaterThan(0);
  await waitForRun(page, firstRun, "success");
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(page.locator(".attempt-log").last()).toContainText(
    `hello-workspace-${suffix}-a`,
    { timeout: 30_000 },
  );

  // Switch tasks from the explorer without leaving the workspace: Task B must
  // start with a clean console, never Task A's run header or log lines.
  await page.getByRole("link", { name: second.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${second.dagId}`));
  await expect(page.getByRole("heading", { name: second.name })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(/^Run \d+$/)).toHaveCount(0);
  await expect(
    page.getByText("Run the task, or pick a run in History, to stream its node logs here."),
  ).toBeVisible();
  await expect(page.locator(".attempt-log")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(`hello-workspace-${suffix}-a`);

  // Running Task B shows only Task B's log; the stale Task A output stays gone.
  const secondGreeting = page.locator("label").filter({ hasText: "greeting" }).locator("input");
  await secondGreeting.fill("second");
  await page.getByRole("button", { name: "Run task" }).click();
  await expect(page.getByText(/^Run \d+$/).first()).toBeVisible({ timeout: 20_000 });
  const secondRunLabel = (await page.getByText(/^Run \d+$/).first().textContent()) ?? "";
  const secondRun = Number.parseInt(secondRunLabel.replace("Run ", ""), 10);
  expect(secondRun).toBeGreaterThan(0);
  expect(secondRun).not.toBe(firstRun);
  await waitForRun(page, secondRun, "success");
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(page.locator(".attempt-log").last()).toContainText(
    `hello-workspace-${suffix}-b`,
    { timeout: 30_000 },
  );
  await expect(page.locator("body")).not.toContainText(`hello-workspace-${suffix}-a`);

  expect(errors).toEqual([]);
});

test("history opens each task's latest run on the run detail console", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}-switch`;
  const first = await seedTask(page, `${suffix}-a`);
  const second = await seedTask(page, `${suffix}-b`);
  const firstRun = await triggerAndWait(page, first.dagId, "success", { greeting: "first" });
  const secondRun = await triggerAndWait(page, second.dagId, "success", { greeting: "second" });

  await page.goto(`/tasks/${first.dagId}`);
  await expect(page.getByRole("heading", { name: first.name })).toBeVisible();
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: /^Actions for run / }).first().click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${firstRun}$`));
  const firstConsole = page.getByRole("region", { name: "Run log console" });
  await expect(firstConsole).toBeVisible();
  await firstConsole.getByRole("button", { name: "Expand all" }).click();
  await expect(firstConsole.locator(".attempt-log").last()).toContainText(
    `hello-workspace-${suffix}-a`,
  );

  await page.goto(`/tasks/${second.dagId}`);
  await expect(page.getByRole("heading", { name: second.name })).toBeVisible();
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: /^Actions for run / }).first().click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${secondRun}$`));
  const secondConsole = page.getByRole("region", { name: "Run log console" });
  await expect(secondConsole).toContainText(`hello-workspace-${suffix}-b`, { timeout: 20_000 });
  await expect(secondConsole).not.toContainText(`hello-workspace-${suffix}-a`);

  expect(errors).toEqual([]);
});

test("task header shows the schedule read-only", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = `${Date.now()}-schedule`;
  const task = await seedTask(page, suffix);
  const schedule = await page.request.put(`/api/dags/${task.dagId}/schedule`, {
    data: {
      enabled: true,
      cron: "0 9 * * *",
      timezone: "Asia/Macau",
      catch_up: true,
    },
  });
  expect(schedule.ok(), await schedule.text()).toBeTruthy();

  await page.goto(`/tasks/${task.dagId}`);
  const badge = page.getByTestId("task-schedule");
  await expect(badge).toContainText("0 9 * * *");
  await expect(badge).toContainText("Asia/Macau");
  // The header badge is read-only; schedule changes live in Design → Settings.
  await expect(badge.getByRole("link")).toHaveCount(0);
  await expect(badge.getByRole("button")).toHaveCount(0);

  await page.getByRole("tab", { name: "Design" }).click();
  await page.getByRole("button", { name: "Task settings" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole("tab", { name: "Schedule" }).click();
  await expect(page.getByRole("switch", { name: "Schedule enabled" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
});

test("Design keeps the explorer state and task switching keeps the active tab", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-tabs`;
  const first = await seedTask(page, `${suffix}-a`);
  const second = await seedTask(page, `${suffix}-b`);

  await page.goto(`/tasks/${first.dagId}`);
  await expect(page.getByRole("heading", { name: first.name })).toBeVisible();
  const explorer = page.locator('aside[aria-label="Task explorer"]');
  await expect(explorer).toBeVisible();

  // Opening Design must not collapse the explorer on its own.
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute("aria-selected", "true");
  await expect(explorer).toBeVisible();

  // A manual collapse survives tab changes.
  await page.getByRole("button", { name: "Collapse explorer" }).click();
  await expect(page.getByRole("button", { name: "Expand explorer" })).toBeVisible();
  await page.getByRole("tab", { name: "Run" }).click();
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page.getByRole("button", { name: "Expand explorer" })).toBeVisible();

  // Picking another task in the explorer keeps the reader on Design.
  await page.getByRole("button", { name: "Expand explorer" }).click();
  await page.getByRole("link", { name: second.name }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${second.dagId}\\?tab=design$`));
  await expect(page.getByRole("heading", { name: second.name }).first()).toBeVisible();
  await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute("aria-selected", "true");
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

test("Task header uses unified lightweight metadata across themes and widths", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}-header`;
  const folder = (await json(
    await page.request.post("/api/folders", {
      data: { name: `E2E Header Folder ${suffix}` },
    }),
  )) as { id: number; name: string };
  const task = await seedTask(page, suffix, folder.id);
  const longName = `E2E header task ${suffix} with a deliberately long human readable title that wraps cleanly at narrow desktop widths`;
  await json(
    await page.request.patch(`/api/dags/${task.dagId}`, {
      data: { name: longName },
    }),
  );
  const cron = "0,15,30,45 8-18 * * 1-5";
  const timezone = "America/Argentina/Buenos_Aires";
  const schedule = await page.request.put(`/api/dags/${task.dagId}/schedule`, {
    data: { enabled: true, cron, timezone, catch_up: true },
  });
  await json(schedule);
  const scheduleText = `${cron} · ${timezone}`;

  await page.goto(`/tasks/${task.dagId}`);
  await expect(page.getByRole("heading", { name: longName })).toBeVisible({
    timeout: 20_000,
  });
  const header = page.locator("header").filter({ has: page.getByTestId("task-header-tags") });
  await expect(header.getByTestId("task-folder-badge")).toHaveText(folder.name);
  await expect(header.getByTestId("task-schedule")).toContainText(scheduleText);
  await expect(header.getByTestId("task-id")).toHaveText(`#${task.dagId}`);
  await expect(header.getByText(`task ${task.dagId}`, { exact: true })).toHaveCount(0);

  for (const theme of ["light", "dark"] as const) {
    const isDark = await page
      .locator("html")
      .evaluate((element) => element.classList.contains("dark"));
    if (isDark !== (theme === "dark")) {
      await page
        .getByRole("button", { name: theme === "dark" ? "Dark theme" : "Light theme" })
        .click();
      await expect
        .poll(() =>
          page.locator("html").evaluate((element) => element.classList.contains("dark")),
        )
        .toBe(theme === "dark");
    }

    for (const width of [1440, 1280, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(header.getByTestId("task-id")).toBeVisible();
      await expect(header.getByTestId("task-schedule")).toContainText(scheduleText);

      const meta = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="task-header-meta"]');
        const pick = (testId: string) => {
          const element = document.querySelector(`[data-testid="${testId}"]`);
          if (!(element instanceof HTMLElement)) throw new Error(`missing ${testId}`);
          const style = getComputedStyle(element);
          return {
            fontSize: style.fontSize,
            color: style.color,
            backgroundColor: style.backgroundColor,
            borderTopWidth: style.borderTopWidth,
            borderRightWidth: style.borderRightWidth,
            borderBottomWidth: style.borderBottomWidth,
            borderLeftWidth: style.borderLeftWidth,
            borderRadius: style.borderRadius,
            fontVariantNumeric: style.fontVariantNumeric,
            text: element.textContent?.trim() ?? "",
          };
        };
        return {
          folder: pick("task-folder-badge"),
          schedule: pick("task-schedule"),
          id: pick("task-id"),
          order: root
            ? [...root.children].map(
                (child) => (child as HTMLElement).dataset.testid ?? "unknown",
              )
            : [],
        };
      });
      expect(meta.folder.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(meta.schedule.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      for (const value of [
        meta.folder.borderTopWidth,
        meta.folder.borderRightWidth,
        meta.folder.borderBottomWidth,
        meta.folder.borderLeftWidth,
        meta.schedule.borderTopWidth,
        meta.schedule.borderRightWidth,
        meta.schedule.borderBottomWidth,
        meta.schedule.borderLeftWidth,
      ]) {
        expect(value).toBe("0px");
      }
      expect(meta.folder.borderRadius).toBe("0px");
      expect(meta.schedule.borderRadius).toBe("0px");
      expect(meta.schedule.fontSize).toBe(meta.folder.fontSize);
      expect(meta.schedule.color).toBe(meta.folder.color);
      expect(meta.id.text).toBe(`#${task.dagId}`);
      expect(meta.id.fontVariantNumeric).toContain("tabular-nums");
      expect(meta.order).toEqual([
        "task-folder-badge",
        "task-meta-separator",
        "task-schedule",
        "task-meta-separator",
        "task-id",
      ]);

      const panes = await page.evaluate(() => {
        const pane = document.querySelector(".task-workspace-pane");
        const tags = document.querySelector('[data-testid="task-header-tags"]');
        const header = tags?.closest("header");
        if (!(pane instanceof HTMLElement) || !(tags instanceof HTMLElement) || !header) {
          throw new Error("task workspace header is missing");
        }
        const paneRect = pane.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const tagsRect = tags.getBoundingClientRect();
        return {
          viewportWidth: window.innerWidth,
          paneOverflow: pane.scrollWidth - pane.clientWidth,
          headerLeft: headerRect.left,
          headerRight: headerRect.right,
          tagsLeft: tagsRect.left,
          tagsRight: tagsRect.right,
          paneLeft: paneRect.left,
          paneRight: paneRect.right,
        };
      });
      expect(panes.paneOverflow, `${theme} ${width}px pane overflow`).toBeLessThanOrEqual(1);
      expect(panes.headerLeft, `${theme} ${width}px header left`).toBeGreaterThanOrEqual(0);
      expect(panes.headerRight, `${theme} ${width}px header right`).toBeLessThanOrEqual(
        panes.viewportWidth + 1,
      );
      expect(panes.tagsLeft).toBeGreaterThanOrEqual(panes.paneLeft - 1);
      expect(panes.tagsRight).toBeLessThanOrEqual(panes.paneRight + 1);

      const controlLocators = [
        page.getByTestId("task-enabled-control"),
        page.getByRole("button", { name: "Access", exact: true }),
        page.getByRole("button", { name: "Refresh", exact: true }),
        page.getByRole("button", { name: "Task actions", exact: true }),
      ];
      const boxes = [];
      for (const locator of controlLocators) {
        await expect(locator, `${theme} ${width}px control`).toBeVisible();
        const box = await locator.boundingBox();
        expect(box, `${theme} ${width}px control box`).not.toBeNull();
        boxes.push(box!);
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
      }
      const tagsBox = await page.getByTestId("task-header-tags").boundingBox();
      expect(tagsBox, `${theme} ${width}px tags box`).not.toBeNull();
      const overlaps = (
        a: { x: number; y: number; width: number; height: number },
        b: { x: number; y: number; width: number; height: number },
      ) =>
        a.x < b.x + b.width - 1 &&
        a.x + a.width > b.x + 1 &&
        a.y < b.y + b.height - 1 &&
        a.y + a.height > b.y + 1;
      for (let index = 0; index < boxes.length; index += 1) {
        expect(
          overlaps(tagsBox!, boxes[index]),
          `${theme} ${width}px tags overlap control ${index}`,
        ).toBe(false);
        for (let other = index + 1; other < boxes.length; other += 1) {
          expect(
            overlaps(boxes[index], boxes[other]),
            `${theme} ${width}px controls ${index}/${other} overlap`,
          ).toBe(false);
        }
      }
    }
  }

  // A task without a folder begins with the schedule, never an orphan separator.
  const loose = await seedTask(page, `${Date.now()}-loose-header`);
  await page.goto(`/tasks/${loose.dagId}`);
  await expect(page.getByRole("heading", { name: loose.name })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId("task-folder-badge")).toHaveCount(0);
  await expect(page.getByTestId("task-schedule")).toContainText("Manual");
  await expect(page.getByTestId("task-id")).toHaveText(`#${loose.dagId}`);
  await expect(page.getByTestId("task-meta-separator")).toHaveCount(1);
  const looseOrder = await page
    .locator('[data-testid="task-header-meta"] > *')
    .evaluateAll((children) =>
      children.map((child) => (child as HTMLElement).dataset.testid ?? "unknown"),
    );
  expect(looseOrder).toEqual(["task-schedule", "task-meta-separator", "task-id"]);
  for (const theme of ["light", "dark"] as const) {
    const isDark = await page
      .locator("html")
      .evaluate((element) => element.classList.contains("dark"));
    if (isDark !== (theme === "dark")) {
      await page
        .getByRole("button", { name: theme === "dark" ? "Dark theme" : "Light theme" })
        .click();
      await expect
        .poll(() =>
          page.locator("html").evaluate((element) => element.classList.contains("dark")),
        )
        .toBe(theme === "dark");
    }
    await expect(page.getByTestId("task-folder-badge")).toHaveCount(0);
    await expect(page.getByTestId("task-id")).toHaveText(`#${loose.dagId}`);
  }

  expect(errors).toEqual([]);
});

test("Task header wraps a 150+ char spaceless title cleanly at 1024px", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const folder = (await json(
    await page.request.post("/api/folders", {
      data: { name: `E2E Long Title Folder ${suffix}` },
    }),
  )) as { id: number; name: string };
  const task = await seedTask(page, suffix, folder.id);
  const spacelessTitle = `E2E_${suffix}_${"VeryLongContinuousTaskTitleSegment".repeat(5)}`;
  expect(spacelessTitle.length).toBeGreaterThanOrEqual(150);
  expect(spacelessTitle).not.toMatch(/\s/);
  await json(
    await page.request.patch(`/api/dags/${task.dagId}`, {
      data: { name: spacelessTitle },
    }),
  );

  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto(`/tasks/${task.dagId}`);
  await expect(page.getByRole("heading", { name: spacelessTitle })).toBeVisible({
    timeout: 20_000,
  });

  const metrics = await page.evaluate(() => {
    const pane = document.querySelector(".task-workspace-pane");
    const tags = document.querySelector('[data-testid="task-header-tags"]');
    const header = tags?.closest("header");
    if (!(pane instanceof HTMLElement) || !(header instanceof HTMLElement)) {
      throw new Error("workspace header missing");
    }
    const headerRect = header.getBoundingClientRect();
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      paneOverflow: pane.scrollWidth - pane.clientWidth,
      headerRight: headerRect.right,
      viewportWidth: window.innerWidth,
    };
  });
  expect(metrics.docOverflow).toBeLessThanOrEqual(1);
  expect(metrics.paneOverflow).toBeLessThanOrEqual(1);
  expect(metrics.headerRight).toBeLessThanOrEqual(metrics.viewportWidth + 1);

  expect(errors).toEqual([]);
});

test("Task settings separates General and Schedule and warns before discarding unsaved edits", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const task = await seedTask(page, `${Date.now()}-settings`);

  await page.goto(`/tasks/${task.dagId}?tab=design`);
  await expect(page.getByTestId("operator-palette")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Task settings" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "General" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "Save settings" })).toBeVisible();

  const drawer = page.getByRole("dialog");
  const taskName = drawer
    .locator("label")
    .filter({ hasText: "Task name" })
    .locator("input");
  await taskName.fill(`${task.name} edited`);
  await expect(page.getByRole("tab", { name: /^General/ }).getByText("Unsaved")).toBeVisible();

  // Leaving a dirty General tab asks before dropping the edits.
  await page.getByRole("tab", { name: "Schedule" }).click();
  await expect(page.getByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(page.getByRole("tab", { name: /^General/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(taskName).toHaveValue(`${task.name} edited`);

  await page.getByRole("tab", { name: "Schedule" }).click();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("tab", { name: /^Schedule/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // The Schedule tab never offers the outer Save settings button.
  await expect(page.getByRole("button", { name: "Save settings" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save schedule" })).toBeVisible();
  await expect(
    page.getByText("This schedule is off. Turn it on to run the task automatically."),
  ).toBeVisible({ timeout: 20_000 });

  await page.getByRole("switch", { name: "Schedule enabled" }).click();
  await expect(page.getByRole("tab", { name: /^Schedule/ }).getByText("Unsaved")).toBeVisible();

  // Switching tabs or closing the drawer warns while the schedule is dirty.
  await page.getByRole("tab", { name: "General" }).click();
  await expect(page.getByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(page.getByRole("tab", { name: /^Schedule/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toBeVisible();

  await drawer.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toHaveCount(0);
});

test("unpublished task Schedule tab shows the info hint without marking dirty", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E unpublished schedule ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  await page.goto(`/tasks/${dagId}?tab=design`);
  await expect(page.getByTestId("operator-palette")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Task settings" }).click();
  await page.getByRole("tab", { name: "Schedule" }).click();
  await expect(page.getByText("Schedule needs a published version")).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Schedule/ }).getByText("Unsaved")).toHaveCount(0);

  await page.getByRole("tab", { name: "General" }).click();
  await expect(page.getByRole("heading", { name: "Discard unsaved changes?" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Task settings" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toHaveCount(0);
});

test("new tasks open in embedded Design and standalone Design still works", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await page.getByTestId("explorer-new-menu-trigger").click();
  await page.getByRole("menuitem", { name: /New task/ }).click();
  const name = `E2E embedded create ${Date.now()}`;
  await page.getByPlaceholder("Task name").fill(name);
  await page.getByRole("button", { name: "Create" }).click();

  await expect(page).toHaveURL(/\/tasks\/\d+\?tab=design$/);
  await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();
  await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("operator-palette")).toBeVisible({ timeout: 20_000 });
  // Both the task workspace header and the embedded Design header show the name.
  await expect(page.getByRole("heading", { name }).first()).toBeVisible();

  const created = await page.request.post("/api/dags", {
    data: { name: `E2E standalone design ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const standaloneId = (await created.json()).id as number;
  await page.goto(`/tasks/${standaloneId}/design`);
  const palette = page.getByTestId("operator-palette");
  await expect(palette.getByRole("button", { name: "Bash", exact: true })).toBeEnabled({
    timeout: 20_000,
  });
  await palette.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await expect(page.getByText("Unsaved").first()).toBeVisible();
});
