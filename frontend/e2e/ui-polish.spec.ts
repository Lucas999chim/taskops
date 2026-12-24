import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function definition() {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [],
        position: { x: 40, y: 120 },
      },
      {
        id: "bash",
        display_name: "Bash",
        operator: "bash",
        config: { command: "echo polish" },
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "bash" }],
  };
}

async function seedTask(page: Page) {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E ui polish ${suffix}`, concurrency: 2 },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: definition() },
  });
  expect(draft.status(), await draft.text()).toBe(200);
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: definition() },
  });
  expect(version.status(), await version.text()).toBe(201);
  return { dagId, suffix };
}

test("history names the trigger and the Run tab leaves Design through the guard", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { dagId } = await seedTask(page);
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status(), await triggered.text()).toBe(201);

  await page.goto(`/tasks/${dagId}?tab=history`);
  await expect(page.getByRole("heading", { name: /E2E ui polish/ })).toBeVisible();
  const historyRow = page.getByRole("row").filter({ hasText: "Manual" });
  await expect(historyRow.first()).toBeVisible();

  await page.goto(`/tasks/${dagId}?tab=design`);
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.getByText("Unsaved").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Exit editing" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Discard & leave", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=run$`));
  await expect(page.getByRole("button", { name: "Run task" })).toBeVisible();

  // A clean tab switch also lands on Run, with no Exit editing button on the canvas.
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("You are editing")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Exit editing" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=run$`));
});

test("inspector defaults, copy/paste and the searchable timezone", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { dagId } = await seedTask(page);
  await page.goto(`/tasks/${dagId}?tab=design`);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();

  // Trigger rule starts collapsed when left at the default; expand it to inspect.
  const triggerBlock = page.locator("section.inspector-block").filter({ hasText: "Trigger rule" });
  await expect(triggerBlock).toHaveAttribute("data-expanded", "false");
  await triggerBlock.getByRole("button", { name: "Trigger rule" }).click();
  await expect(triggerBlock).toHaveAttribute("data-expanded", "true");

  const trigger = page.getByRole("combobox", { name: "Trigger rule" });
  await expect(trigger).toContainText("All upstream succeeded");
  const optionTexts = await trigger.locator("option").allTextContents();
  expect(optionTexts).not.toContain("Select");

  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await expect(page.locator(".react-flow__node").filter({ hasText: "Bash" })).toHaveCount(2);

  await page.getByRole("button", { name: "Task inputs and variables" }).click();
  await expect(page.getByText("Task inputs and variables").last()).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await page.getByRole("button", { name: "Task settings" }).click();
  await page.getByRole("tab", { name: "Schedule" }).click();
  const scheduleSwitch = page.getByRole("switch", { name: "Schedule enabled" });
  const timezone = page.getByRole("combobox", { name: "Timezone" });
  // The settings dialog loads the schedule asynchronously after the tab
  // mounts. Wait for the load to land before toggling: a response arriving
  // after the click resets the switch to off and disables the timezone input.
  await expect(
    page.getByText("This schedule is off. Turn it on to run the task automatically."),
  ).toBeVisible();
  await scheduleSwitch.click();
  await expect(scheduleSwitch).toBeChecked();
  await expect(timezone).toBeEditable();
  await timezone.focus();
  await timezone.fill("Kuala");
  await timezone.press("Enter");
  await expect(timezone).toHaveValue(/Kuala/);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toHaveCount(0);
});

test("runs read the node filter from the URL and keep rows across tabs", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { dagId, suffix } = await seedTask(page);
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status(), await triggered.text()).toBe(201);

  await page.goto(`/runs?tab=node-runs&dag_id=${dagId}`);
  await expect(page.getByRole("tab", { name: "Node Runs" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "Node Runs" }).getByLabel("Task filter")).toContainText(suffix);

  await page.getByRole("tab", { name: "Task Runs" }).click();
  const taskRow = page.getByRole("row").filter({ hasText: suffix }).first();
  await expect(taskRow).toBeVisible({ timeout: 20_000 });
  await page.getByRole("tab", { name: "Node Runs" }).click();
  await page.getByRole("tab", { name: "Task Runs" }).click();
  await expect(taskRow).toBeVisible();
});

test("tasks offers New folder from the overview", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const name = `E2E folder polish ${Date.now()}`;
  await page.goto("/tasks");
  await expect(page.getByRole("button", { name: "New folder" }).first()).toBeVisible();
  await page.getByRole("button", { name: "New folder" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("New folder");
  await dialog.getByLabel("Folder name").fill(name);
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(page.getByRole("button", { name: `Open folder ${name}` })).toBeVisible({
    timeout: 20_000,
  });

  const renamed = `${name} renamed`;
  await page.getByRole("button", { name: `Folder actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const renameDialog = page.getByRole("dialog");
  await expect(renameDialog).toContainText("Rename folder");
  await renameDialog.getByLabel("Folder name").fill(renamed);
  await renameDialog.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByRole("button", { name: `Open folder ${renamed}` })).toBeVisible({
    timeout: 20_000,
  });
});

test("admin and connections keep the active tab in the URL", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.goto("/admin?tab=roles");
  await expect(page.getByRole("tab", { name: "Roles" })).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(page.getByRole("tab", { name: "Roles" })).toHaveAttribute("aria-selected", "true");

  await page.goto("/connections?tab=hosts");
  await expect(page.getByRole("tab", { name: "Hosts" })).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(page.getByRole("tab", { name: "Hosts" })).toHaveAttribute("aria-selected", "true");
});

test("selecting a run node does not refit the DAG viewport", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId } = await seedTask(page);
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await expect
    .poll(
      async () => (await (await page.request.get(`/api/runs/${runId}`)).json()).status,
      { timeout: 40_000 },
    )
    .toBe("success");

  await page.goto(`/runs/${runId}`);
  const viewport = page.locator(".react-flow__viewport");
  await expect(viewport).toBeVisible({ timeout: 20_000 });
  const before = await viewport.getAttribute("style");
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await expect(page.getByRole("region", { name: "Run console" })).toBeVisible();
  expect(await viewport.getAttribute("style")).toBe(before);
});
