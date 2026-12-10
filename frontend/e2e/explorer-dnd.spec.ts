import { expect, test, type APIResponse, type Page } from "@playwright/test";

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

/**
 * Native HTML5 drag events, dispatched through the real React handlers with a
 * shared DataTransfer. Playwright's pointer drag cannot carry a DataTransfer.
 */
async function startDrag(page: Page, taskId: number) {
  await page.evaluate((id) => {
    const source = document.querySelector<HTMLElement>(`[data-task-id="${id}"]`);
    if (!source) throw new Error(`task ${id} is not in the explorer`);
    const dataTransfer = new DataTransfer();
    (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag = dataTransfer;
    source.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
    );
  }, taskId);
}

async function hoverDropTarget(page: Page, folderKey: string) {
  await page.evaluate((key) => {
    const dataTransfer = (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag;
    const target = document.querySelector<HTMLElement>(`[data-drop-folder="${key}"]`);
    if (!dataTransfer || !target) throw new Error(`drop target ${key} is not available`);
    for (const type of ["dragenter", "dragover"]) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  }, folderKey);
}

async function dropOnTarget(page: Page, folderKey: string) {
  await page.evaluate((key) => {
    const dataTransfer = (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag;
    const target = document.querySelector<HTMLElement>(`[data-drop-folder="${key}"]`);
    if (!dataTransfer || !target) throw new Error(`drop target ${key} is not available`);
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, folderKey);
}

async function endDrag(page: Page, taskId: number) {
  await page.evaluate((id) => {
    const dataTransfer = (window as unknown as { __taskDrag?: DataTransfer }).__taskDrag;
    const source = document.querySelector<HTMLElement>(`[data-task-id="${id}"]`);
    source?.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }),
    );
  }, taskId);
}

async function dragTask(page: Page, taskId: number, folderKey: string) {
  await startDrag(page, taskId);
  await hoverDropTarget(page, folderKey);
  await expect(page.locator(`[data-drop-folder="${folderKey}"]`)).toHaveClass(/ring-primary/);
  await dropOnTarget(page, folderKey);
  await endDrag(page, taskId);
}

async function seedFolder(page: Page, name: string) {
  return (await json(await page.request.post("/api/folders", { data: { name } }))) as {
    id: number;
    name: string;
  };
}

async function seedTask(page: Page, name: string) {
  return (await json(await page.request.post("/api/dags", { data: { name } }))) as {
    id: number;
  };
}

function group(page: Page, folderKey: string) {
  return page.locator(`[data-drop-folder="${folderKey}"]`);
}

test("explorer drag-and-drop moves tasks between folders and unassigned", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderA = await seedFolder(page, `E2E dnd A ${suffix}`);
  const folderB = await seedFolder(page, `E2E dnd B ${suffix}`);
  const taskName = `E2E dnd task ${suffix}`;
  const task = await seedTask(page, taskName);

  await page.goto("/tasks");
  const taskLink = page.getByRole("link", { name: taskName, exact: true });
  await expect(taskLink).toBeVisible();

  // Unassigned -> Folder A
  await dragTask(page, task.id, String(folderA.id));
  await expect(group(page, String(folderA.id)).getByRole("link", { name: taskName })).toBeVisible();
  await expect(page.getByText(`"${taskName}" moved to ${folderA.name}`)).toBeVisible();
  await page.reload();
  await expect(group(page, String(folderA.id)).getByRole("link", { name: taskName })).toBeVisible({
    timeout: 15_000,
  });

  // Folder A -> Folder B
  await dragTask(page, task.id, String(folderB.id));
  await expect(group(page, String(folderB.id)).getByRole("link", { name: taskName })).toBeVisible();
  await page.reload();
  await expect(group(page, String(folderB.id)).getByRole("link", { name: taskName })).toBeVisible({
    timeout: 15_000,
  });

  // Folder B -> Unassigned (the drop zone appears only while dragging)
  await startDrag(page, task.id);
  await hoverDropTarget(page, "unassigned");
  await expect(group(page, "unassigned")).toHaveClass(/ring-primary/);
  await dropOnTarget(page, "unassigned");
  await endDrag(page, task.id);
  await expect(group(page, "unassigned").getByRole("link", { name: taskName })).toBeVisible();
  await page.reload();
  await expect(group(page, "unassigned").getByRole("link", { name: taskName })).toBeVisible({
    timeout: 15_000,
  });

  // The move reached the API, not just local state.
  const body = await json(await page.request.get(`/api/dags/${task.id}`));
  expect(body.folder_id).toBeNull();
});

test("task settings folder select keeps the explorer in sync", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderA = await seedFolder(page, `E2E settings A ${suffix}`);
  const folderB = await seedFolder(page, `E2E settings B ${suffix}`);
  const taskName = `E2E settings task ${suffix}`;
  const task = await seedTask(page, taskName);

  await page.goto(`/tasks/${task.id}?tab=design`);
  await page.getByRole("button", { name: "Task settings" }).click();
  const folderSelect = page.getByRole("combobox", { name: "Folder" });
  await expect(folderSelect).toBeVisible();
  await folderSelect.click();
  await page.getByRole("option", { name: folderA.name }).click();
  await expect(folderSelect).toContainText(folderA.name);
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Task settings saved").last()).toBeVisible();
  await expect
    .poll(async () => (await (await page.request.get(`/api/dags/${task.id}`)).json()).folder_id)
    .toBe(folderA.id);

  // The embedded explorer refreshes after the save and stays open.
  await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();
  await expect(group(page, String(folderA.id)).getByRole("link", { name: taskName })).toBeVisible();

  // Reopen settings and move it again, then confirm persistence after reload.
  await page.getByRole("button", { name: "Task settings" }).click();
  await page.getByRole("combobox", { name: "Folder" }).click();
  await page.getByRole("option", { name: folderB.name }).click();
  await expect(page.getByRole("combobox", { name: "Folder" })).toContainText(folderB.name);
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Task settings saved").last()).toBeVisible();
  await expect
    .poll(async () => (await (await page.request.get(`/api/dags/${task.id}`)).json()).folder_id)
    .toBe(folderB.id);

  await page.goto("/tasks");
  await expect(group(page, String(folderB.id)).getByRole("link", { name: taskName })).toBeVisible();
  await page.reload();
  await expect(group(page, String(folderB.id)).getByRole("link", { name: taskName })).toBeVisible();

  const body = await json(await page.request.get(`/api/dags/${task.id}`));
  expect(body.folder_id).toBe(folderB.id);
});

test("embedded design has a single save control and no duplicate access button", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const task = await seedTask(page, `E2E dedup task ${suffix}`);

  await page.goto(`/tasks/${task.id}?tab=design`);
  await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(1, {
    timeout: 20_000,
  });
  await expect(page.locator('.canvas-tool[aria-label="Save draft"]')).toHaveCount(0);

  // The workspace header owns task access while the design tab is embedded.
  await expect(page.getByRole("button", { name: "Access", exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole("button", { name: "Task settings" }).click();
  await expect(page.getByRole("button", { name: "Manage task access" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Folder" })).toBeVisible();
});
