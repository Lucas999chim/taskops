import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function deleteBestEffort(page: Page, url: string) {
  const response = await page.request.delete(url).catch(() => null);
  if (response && !response.ok() && response.status() !== 404 && response.status() !== 409) {
    console.warn(`Cleanup delete failed for ${url}: ${response.status()}`);
  }
}

test("Start node Inspector edits Run Inputs & Task Variables and removes top-bar Inputs button", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);

  const suffix = Date.now();
  let dagId: number | null = null;
  try {
    const created = await page.request.post("/api/dags", {
      data: { name: `E2E Start Inputs ${suffix}`, concurrency: 1 },
    });
    expect(created.status()).toBe(201);
    dagId = (await created.json()).id as number;

    const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
      data: {
        definition: {
          nodes: [
            {
              id: "start",
              display_name: "Start",
              operator: "start",
              config: {},
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 40, y: 160 },
            },
            {
              id: "echo",
              display_name: "Echo greeting",
              operator: "bash",
              config: {
                command: "echo \"{{ input.greeting }} {{ var.TEAM_TAG }}\"",
              },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 320, y: 160 },
            },
          ],
          edges: [{ source: "start", target: "echo" }],
          variables: [],
        },
      },
    });
    expect(draft.status()).toBe(200);

    await page.goto(`/tasks/${dagId}?tab=design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);

    // Top-bar duplicate Inputs button is removed.
    await expect(page.getByRole("button", { name: "Task inputs and variables" })).toHaveCount(0);

    // Select Start node: Identity, Run Inputs (open), Task Variables (collapsed with summary).
    await page.getByTestId("operator-node-start").click();
    const inspector = page.locator("#design-inspector");
    const inputsBlock = inspector.getByTestId("start-inputs-block");
    const varsBlock = inspector.getByTestId("start-variables-block");
    await expect(inputsBlock).toHaveAttribute("data-expanded", "true");
    await expect(varsBlock).toHaveAttribute("data-expanded", "false");
    await expect(varsBlock.getByTestId("inspector-block-summary")).toHaveText("No variables");

    // Add a Run Input with default value.
    await inputsBlock.getByTestId("start-input-add").click();
    const inputCard = inputsBlock.getByTestId("start-input-card-0");
    await inputCard.getByLabel("Name").fill("greeting");
    await inputCard.getByLabel("Default").fill("hello-start-input");

    // Expand Task Variables and add a variable.
    await varsBlock.getByRole("button", { name: "Task Variables" }).click();
    await expect(varsBlock).toHaveAttribute("data-expanded", "true");
    await varsBlock.getByTestId("start-variable-add").click();
    const varRow = varsBlock.getByTestId("start-variable-row-0");
    await varRow.getByLabel("Name").fill("TEAM_TAG");
    await varRow.getByLabel("Value").fill("ops-core");

    // Verify zero horizontal overflow inside the inspector in Light & Dark themes.
    const lightOverflow = await inspector.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(lightOverflow).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "Dark theme" }).click();
    const darkOverflow = await inspector.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(darkOverflow).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "Light theme" }).click();

    // Collapsed summaries reflect current counts.
    await inputsBlock.getByRole("button", { name: "Run Inputs" }).click();
    await expect(inputsBlock.getByTestId("inspector-block-summary")).toHaveText("1 input");
    await varsBlock.getByRole("button", { name: "Task Variables" }).click();
    await expect(varsBlock.getByTestId("inspector-block-summary")).toHaveText("1 variable");
    await inputsBlock.getByRole("button", { name: "Run Inputs" }).click();
    await varsBlock.getByRole("button", { name: "Task Variables" }).click();

    // Save draft & publish.
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "Publish version" }).click();
    const publishDialog = page.getByRole("dialog");
    await publishDialog.getByRole("button", { name: "Publish" }).click();
    await expect(page.getByText("Published v1")).toBeVisible({ timeout: 15_000 });

    // Switch to v1 (read-only) and verify controls are disabled/locked.
    const versionSelect = page.getByRole("combobox", { name: "Version" });
    await versionSelect.click();
    await page.getByRole("option", { name: /v1/ }).click();
    await page.getByTestId("operator-node-start").click();
    await expect(inspector.getByTestId("start-input-add")).toBeDisabled();
    await expect(inspector.getByTestId("start-variable-add")).toBeDisabled();

    // Verify the saved definition runs with the configured input default and variable.
    const runResponse = await page.request.post(`/api/dags/${dagId}/trigger`, {
      data: { inputs: {} },
    });
    expect(runResponse.status()).toBe(201);
    const runId = (await runResponse.json()).id as number;
    await expect
      .poll(
        async () =>
          (await (await page.request.get(`/api/runs/${runId}`)).json()).status as string,
        { timeout: 45_000 },
      )
      .toBe("success");
    const run = await (await page.request.get(`/api/runs/${runId}`)).json();
    const attempts = run.attempts as Array<Record<string, unknown>>;
    const echoAttempt = attempts.find((row) => row.node_id === "echo");
    expect(echoAttempt).toBeTruthy();
    const logResponse = await page.request.get(
      `/api/runs/${runId}/attempts/${echoAttempt!.id as number}/log`,
    );
    expect(logResponse.ok()).toBeTruthy();
    const log = (await logResponse.json()).content as string;
    expect(log).toContain("hello-start-input ops-core");
  } finally {
    // Cleanup is best-effort: a DAG with run history returns 409, and CI uses a fresh disposable database.
    if (dagId !== null) await deleteBestEffort(page, `/api/dags/${dagId}`);
  }
});

test("Explorer + New menu unifies actions across /tasks, /tasks/:id, and mobile drawer", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);

  const suffix = Date.now();
  let folderId: number | null = null;
  let taskId: number | null = null;
  try {
    const folderRes = await page.request.post("/api/folders", {
      data: { name: `E2E inputs folder ${suffix}` },
    });
    expect(folderRes.status()).toBe(201);
    const folder = (await folderRes.json()) as { id: number; name: string };
    folderId = folder.id;
    const taskRes = await page.request.post("/api/dags", {
      data: { name: `E2E inputs task ${suffix}`, folder_id: folder.id, concurrency: 1 },
    });
    expect(taskRes.status()).toBe(201);
    const task = (await taskRes.json()) as { id: number; name: string };
    taskId = task.id;

    // Overview (/tasks) has NO duplicate header buttons when tasks exist.
    await page.goto("/tasks");
    await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
    await expect(page.getByRole("button", { name: "New task", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Import JSON", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New folder", exact: true })).toHaveCount(0);

    // Explorer + New menu shows all three actions with subtitles and closes on Escape.
    await page.getByTestId("explorer-new-menu-trigger").click();
    const menu = page.getByTestId("explorer-new-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /New task.*Blank workflow/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Import JSON.*From exported file/ })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /New folder.*Group tasks/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Folder view has NO duplicate header buttons.
    await page.goto(`/tasks?folder=${folder.id}`);
    await expect(page.getByRole("heading", { name: folder.name })).toBeVisible();
    await expect(page.getByRole("button", { name: "New task", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Import JSON", exact: true })).toHaveCount(0);

    // Task detail (/tasks/:id) keeps Explorer + New menu accessible.
    await page.goto(`/tasks/${task.id}`);
    await expect(page.getByTestId("explorer-new-menu-trigger")).toBeVisible();
    await page.getByTestId("explorer-new-menu-trigger").click();
    await page.getByRole("menuitem", { name: /Import JSON/ }).click();
    await expect(page.getByRole("heading", { name: "Import task JSON" })).toBeVisible();
    await page.keyboard.press("Escape");

    // Mobile drawer (390×844) renders + New menu without clipping or overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Expand explorer" }).click();
    await page.getByTestId("explorer-new-menu-trigger").click();
    const mobileMenu = page.getByTestId("explorer-new-menu");
    await expect(mobileMenu).toBeVisible();
    const box = await mobileMenu.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await page.keyboard.press("Escape");
  } finally {
    if (taskId !== null) await deleteBestEffort(page, `/api/dags/${taskId}`);
    if (folderId !== null) await deleteBestEffort(page, `/api/folders/${folderId}`);
  }
});
