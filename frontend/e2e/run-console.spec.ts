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

function twoStepDefinition(command: string) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 120 },
      },
      {
        id: "n2",
        display_name: "say-hi",
        operator: "bash",
        config: { command },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

async function createPublishedTask(page: Page, command: string) {
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 run ${Date.now()}`, concurrency: 2 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: twoStepDefinition(command) },
  });
  expect(version.status()).toBe(201);
  const versionBody = (await version.json()) as { id: number };
  return { dagId, versionId: versionBody.id };
}

async function waitForRun(page: Page, runId: number, want: string) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const body = await (await page.request.get(`/api/runs/${runId}`)).json();
    if (body.status === want) return body;
    if (body.status === "failed" || body.status === "cancelled") {
      throw new Error(`run ${runId} ended ${body.status}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`run ${runId} did not reach ${want}`);
}

test("run detail opens logs and XCom in a resizable bottom console", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(page, "echo hello-from-phase2");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();

  // Clicking a node switches the console to that node without hiding the DAG.
  await waitForRun(page, runId, "success");
  await page.reload();
  await page.locator(".react-flow__node").filter({ hasText: "say-hi" }).click();

  await expect(page.locator(".run-console__title")).toContainText("say-hi");
  await expect(page.locator(".run-console__log")).toContainText("hello-from-phase2", {
    timeout: 15_000,
  });

  await page.getByRole("tab", { name: "XCom Output" }).click();
  await expect(page.locator(".run-console__body")).toContainText(/no XCom/, {
    timeout: 10_000,
  });

  await page.getByRole("button", { name: "Collapse console" }).click();
  await expect(page.getByRole("button", { name: "Expand console" })).toBeVisible();
  await expect(page.locator(".run-console__body")).toHaveCount(0);
});

test("cancel confirmation explains what happens to running and queued nodes", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(page, "sleep 30");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByText(
      "Completed nodes keep their outputs. Running nodes will be terminated immediately, and queued downstream nodes will not start.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel run" }).click();
  await expect(page.getByText("Run cancelled")).toBeVisible({ timeout: 20_000 });
});

test("Mark Success overrides a failed node and finishes the run", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(page, "exit 1");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  await expect(page.locator("[data-status='failed']").first()).toBeVisible({ timeout: 30_000 });
  await page.locator(".react-flow__node").filter({ hasText: "say-hi" }).click();

  const mark = page.getByRole("button", { name: "Mark Success" });
  await expect(mark).toBeEnabled();
  await mark.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("This overrides the recorded result");
  await dialog.getByRole("button", { name: "Mark success" }).click();

  await expect(page.getByText("Node marked succeeded")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("[data-status='success']").first()).toBeVisible({ timeout: 20_000 });
  await expect(dialog).toHaveCount(0);

  const detail = await (await page.request.get(`/api/runs/${runId}`)).json();
  expect(detail.status).toBe("success");
  const node = detail.attempts.find(
    (row: { node_id: string | null }) => row.node_id === "n2",
  );
  expect(node.status).toBe("success");
  expect(node.read_only).toBe(true);
});
