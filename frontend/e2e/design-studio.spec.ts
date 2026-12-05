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
  await page.locator(".design-toolbar .ant-select").click();
  await page.locator(`.ant-select-item-option[title="v${firstBody.version}"]`).click();

  await expect(page.getByText(`Viewing v${firstBody.version} (Read-only)`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeDisabled();

  await page.getByRole("button", { name: "Run options" }).click();
  await expect(page.getByText("Test Draft (unsaved)")).toBeVisible();
  await expect(page.getByText("Dry Run (no-op)")).toBeVisible();
  await expect(page.getByText(/Run Published v\d+/)).toBeVisible();
});
