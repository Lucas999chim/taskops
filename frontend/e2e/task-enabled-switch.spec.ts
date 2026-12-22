import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";
const DISABLE_CONFIRM =
  "Disable this task? Runners won't see it, external API/triggers will be rejected, and schedules will pause.";

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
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
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

const DEFINITION = {
  nodes: [
    {
      id: "n",
      display_name: "n",
      operator: "bash",
      config: { command: "true" },
    },
  ],
  edges: [],
};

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

async function roleId(page: Page, name: string) {
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const row = roles.find((item) => item.name === name);
  expect(row, `role ${name}`).toBeTruthy();
  return row!.id;
}

test("task master switch hides a disabled task from Runners while Editors keep it", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const errors = watchErrors(page);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const taskName = `E2E enable switch ${suffix}`;
  const created = await json(
    await page.request.post("/api/dags", { data: { name: taskName, concurrency: 2 } }),
  );
  const dagId = created.id as number;
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition: DEFINITION },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${dagId}/schedule`, {
      data: {
        enabled: true,
        daily_time: "09:00",
        timezone: "UTC",
        catch_up: true,
      },
    }),
  );

  const runner = `e2e-switch-runner-${suffix}`;
  const editor = `e2e-switch-editor-${suffix}`;
  for (const username of [runner, editor]) {
    await json(
      await page.request.post("/api/local-users", {
        data: { username, password: "secret123", is_global_admin: false },
      }),
    );
  }
  const editorRole = await roleId(page, "Editor");
  const runnerRole = await roleId(page, "Runner");
  await json(
    await page.request.put(`/api/dags/${dagId}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: runner,
            role_id: runnerRole,
            effect: "allow",
          },
          {
            subject_type: "user",
            subject_id: editor,
            role_id: editorRole,
            effect: "allow",
          },
        ],
      },
    }),
  );

  // A historical formal run exists before the task is taken offline.
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { inputs: {} },
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await waitForRun(page, runId, "success");

  // Admin opens the task workspace: Enabled switch and Next fire are shown.
  await page.goto(`/tasks/${dagId}`);
  const enabledSwitch = page.getByTestId("task-enabled-switch");
  await expect(enabledSwitch).toBeVisible();
  await expect(enabledSwitch).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("task-enabled-state")).toHaveText("Enabled");
  await expect(page.getByTestId("task-next-run")).toBeVisible();

  // Disabling asks for confirmation with the agreed copy.
  await enabledSwitch.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(DISABLE_CONFIRM);
  await page.getByTestId("confirm-disable-task").click();
  await expect(enabledSwitch).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("task-enabled-state")).toHaveText("Disabled");
  await expect(page.getByTestId("task-disabled-badge")).toBeVisible();
  await expect(
    page
      .locator('aside[aria-label="Task explorer"]')
      .getByRole("link", { name: taskName, exact: true })
      .getByTestId("explorer-task-disabled"),
  ).toBeVisible();
  await expect(page.getByTestId("task-next-run")).toHaveCount(0);
  // The saved schedule rule stays visible to Editors while paused.
  await expect(page.getByTestId("task-schedule")).toContainText("Daily 09:00");

  // The Tasks page explorer and Dashboard show the muted badge to admins.
  await page.goto("/tasks");
  const adminExplorerLink = page
    .locator('aside[aria-label="Task explorer"]')
    .getByRole("link", { name: taskName, exact: true });
  await expect(adminExplorerLink).toBeVisible();
  await expect(adminExplorerLink.getByTestId("explorer-task-disabled")).toBeVisible();
  await page.goto("/");
  await page.getByLabel("Search tasks").fill(taskName);
  const dashboardTask = page
    .getByTestId("dashboard-task")
    .filter({ hasText: taskName });
  await expect(dashboardTask).toBeVisible();
  await expect(dashboardTask.getByTestId("dashboard-task-disabled")).toBeVisible();

  // Runner: task disappears from lists/dashboard, detail is hidden, formal
  // trigger returns 409, while the historical run stays readable.
  const runnerContext = await browser.newContext({ baseURL: BASE_URL });
  const runnerPage = await runnerContext.newPage();
  await signIn(runnerPage, runner, "secret123");
  await expect(runnerPage.getByText("No tasks are shared with you")).toBeVisible();
  await expect(
    runnerPage.getByTestId("dashboard-task").filter({ hasText: taskName }),
  ).toHaveCount(0);
  await runnerPage.goto("/tasks");
  await expect(runnerPage.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await expect(runnerPage.getByRole("link", { name: taskName, exact: true })).toHaveCount(0);
  await runnerPage.goto(`/tasks/${dagId}`);
  await expect(runnerPage.getByText("Task could not be loaded")).toBeVisible({
    timeout: 15_000,
  });
  const runnerTrigger = await runnerPage.request.post(`/api/dags/${dagId}/trigger`, {
    data: { inputs: {} },
  });
  expect(runnerTrigger.status()).toBe(409);
  expect((await runnerTrigger.json()).detail).toBe("Task is disabled.");
  await runnerPage.goto(`/runs/${runId}`);
  await expect(
    runnerPage.getByRole("heading", { name: `Run ${runId}`, exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await runnerContext.close();

  // Editor: still sees the disabled task with its badge, can open Design, and
  // can flip it back on in one click.
  const editorContext = await browser.newContext({ baseURL: BASE_URL });
  const editorPage = await editorContext.newPage();
  await signIn(editorPage, editor, "secret123");
  await editorPage.goto("/tasks");
  const explorerLink = editorPage
    .locator('aside[aria-label="Task explorer"]')
    .getByRole("link", { name: taskName, exact: true });
  await expect(explorerLink).toBeVisible();
  await expect(explorerLink.getByTestId("explorer-task-disabled")).toBeVisible();
  await explorerLink.click();
  await expect(editorPage).toHaveURL(new RegExp(`/tasks/${dagId}$`));
  await expect(editorPage.getByTestId("task-disabled-badge")).toBeVisible();
  await expect(editorPage.getByRole("tab", { name: "Design" })).toBeVisible();
  const editorSwitch = editorPage.getByTestId("task-enabled-switch");
  await expect(editorSwitch).toHaveAttribute("aria-checked", "false");
  await editorSwitch.click();
  await expect(editorSwitch).toHaveAttribute("aria-checked", "true");
  await expect(editorPage.getByTestId("task-enabled-state")).toHaveText("Enabled");
  await expect(editorPage.getByTestId("task-disabled-badge")).toHaveCount(0);
  await expect(editorPage.getByTestId("task-next-run")).toBeVisible();
  await editorContext.close();

  // Re-enabled: Runner sees the task again and can open its workspace.
  const runnerAgain = await browser.newContext({ baseURL: BASE_URL });
  const runnerAgainPage = await runnerAgain.newPage();
  await signIn(runnerAgainPage, runner, "secret123");
  await runnerAgainPage.goto("/tasks");
  await expect(
    runnerAgainPage.getByRole("link", { name: taskName, exact: true }),
  ).toBeVisible();
  await runnerAgainPage.goto(`/tasks/${dagId}`);
  await expect(runnerAgainPage.getByRole("heading", { name: taskName })).toBeVisible();
  await runnerAgain.close();

  // Audit page labels both transitions.
  await page.goto("/audit");
  await expect(page.getByText("Task disabled").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Task enabled").first()).toBeVisible({ timeout: 15_000 });

  expect(errors).toEqual([]);
});
