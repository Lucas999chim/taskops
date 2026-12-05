import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("LDAP user or local admin").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
}

function twoStepDefinition() {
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
        display_name: "Bash",
        operator: "bash",
        config: { command: "echo hello" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

test("edge delete button, undo, and the 2-tab operator inspector", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 studio ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeEnabled();
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  // The custom edge reveals an inline × on hover.
  await page.locator(".react-flow__edge").first().hover({ force: true });
  const deleteEdge = page.getByRole("button", { name: "Delete connection start to n2" });
  await expect(deleteEdge).toBeVisible();
  await deleteEdge.click();
  await expect(page.locator(".react-flow__edge")).toHaveCount(0);
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  // Undo restores the deleted connection.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  // Selecting the operator opens the inspector with Config and Advanced tabs.
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await expect(page.getByRole("tab", { name: "Config" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Advanced" })).toBeVisible();
  await expect(page.getByText("Node label")).toBeVisible();

  await page.getByRole("tab", { name: "Advanced" }).click();
  await expect(page.getByText("Timeout (seconds)")).toBeVisible();
  await expect(page.getByText("Retries", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Share output with downstream nodes (XCom)"),
  ).toBeVisible();
  await expect(page.getByText("Delete node")).toBeVisible();
});

test("auto-layout then add still supports quick-add from a source handle", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 quick add ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  // Regression: after Auto-layout and a new node, the source handle must still
  // start a connection instead of dragging the node body.
  await page.getByRole("button", { name: "Auto-layout" }).click();
  await page.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await page.waitForTimeout(600);

  const source = page
    .locator('.react-flow__node[data-id="n2"]')
    .locator(".react-flow__handle.source");
  const handle = await source.boundingBox();
  const canvas = await page.locator(".react-flow__pane").boundingBox();
  expect(handle).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (!handle || !canvas) return;

  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.waitForTimeout(120);
  await page.mouse.down();
  await page.waitForTimeout(120);
  await page.mouse.move(canvas.x + canvas.width * 0.55, canvas.y + canvas.height * 0.75, {
    steps: 12,
  });
  await page.mouse.up();

  await expect(page.getByRole("menu", { name: "Quick add operator" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Python" }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
});

test("older published versions open read-only with a restore action", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 version ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const first = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: twoStepDefinition() },
  });
  expect(first.status()).toBe(201);
  const firstBody = (await first.json()) as { id: number; version: number };

  const secondDefinition = twoStepDefinition();
  secondDefinition.nodes[1].config = { command: "echo v2" };
  const second = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: secondDefinition },
  });
  expect(second.status()).toBe(201);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.getByText("You are editing")).toBeVisible();
  await page.locator(".design-toolbar .ant-select").click();
  const versionOption = page.locator(
    `.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option[title="v${firstBody.version}"]`,
  );
  await expect(versionOption).toBeVisible();
  await versionOption.click();

  await expect(page.getByText(`Viewing v${firstBody.version} (Read-only)`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeDisabled();

  await page.getByRole("button", { name: "Run options" }).click();
  await expect(page.getByText("Test Draft (unsaved)")).toBeVisible();
  await expect(page.getByText("Dry Run (no-op)")).toBeVisible();
  await expect(page.getByText(/Run Published v\d+/)).toBeVisible();
});
