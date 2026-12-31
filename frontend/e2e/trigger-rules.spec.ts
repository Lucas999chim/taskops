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

const POSITIONS: Record<string, { x: number; y: number }> = {
  start: { x: 0, y: 140 },
  gate: { x: 220, y: 140 },
  left: { x: 460, y: 40 },
  right: { x: 460, y: 240 },
  join: { x: 700, y: 140 },
};

function node(
  id: string,
  operator: string,
  config: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    display_name: id,
    operator,
    config,
    pass_output_to_downstream: false,
    inputs: [],
    position: POSITIONS[id] ?? { x: 0, y: 0 },
    ...extra,
  };
}

/** python_branch diamond: gate -> left / right -> join (none_failed_min_one_success). */
function definition() {
  return {
    nodes: [
      node("start", "start", {}),
      node("gate", "python_branch", { code: "print('BRANCH [\"left\"]')" }),
      node("left", "bash", { command: "echo left" }),
      node("right", "bash", { command: "echo right" }),
      node("join", "bash", { command: "echo join" }, { trigger_rule: "none_failed_min_one_success" }),
    ],
    edges: [
      { source: "start", target: "gate" },
      { source: "gate", target: "left" },
      { source: "gate", target: "right" },
      { source: "left", target: "join" },
      { source: "right", target: "join" },
    ],
    variables: [],
  };
}

test("branch join trigger rule runs, renders, and survives both themes", async ({ page }) => {
  test.setTimeout(120_000);
  const consoleErrors: string[] = [];
  const httpErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("response", (response) => {
    const url = response.url();
    if (url.includes("/api/") && response.status() >= 400) {
      httpErrors.push(`${response.status()} ${url}`);
    }
  });

  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E trigger rule ${Date.now()}`, concurrency: 4 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const published = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: definition() },
  });
  expect(published.status()).toBe(201);

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await expect
    .poll(
      async () => (await (await page.request.get(`/api/runs/${runId}`)).json()).status,
      { timeout: 45_000 },
    )
    .toBe("success");

  const body = await (await page.request.get(`/api/runs/${runId}`)).json();
  const rows = new Map(
    (body.attempts as Array<Record<string, unknown>>).map((row) => [row.node_id, row]),
  );
  expect(rows.get("gate")).toMatchObject({ status: "success", selected_nodes: ["left"] });
  expect(rows.get("left")).toMatchObject({ status: "success" });
  expect(rows.get("right")).toMatchObject({ status: "skipped" });
  expect(rows.get("join")).toMatchObject({ status: "success" });

  // Design studio: the selector persists the rule and the canvas shows the badge.
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.getByTestId("operator-palette")).toBeVisible();
  await page.getByRole("button", { name: "Auto-layout" }).click();
  await page.locator(".react-flow__node").filter({ hasText: "join" }).click();
  await expect(page.getByLabel("Trigger rule", { exact: true })).toContainText("None failed, at least one succeeded (branch join)");
  await expect(page.getByTestId("trigger-rule-badge-join")).toHaveText("join");

  // Run detail: the same node is marked as a join, not as an ordinary node.
  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-trigger-rule-join")).toHaveText("join");
  await expect(page.getByText("Succeeded").first()).toBeVisible();
  await expect(page.getByText("Skipped").first()).toBeVisible();
  await expect(page.locator('[data-testid="snapshot-node-right"]')).toContainText(/Skipped/);
  await expect(page.locator('[data-testid="snapshot-node-right"]')).toHaveClass(/is-run-skipped/);
  await expect(page.locator('[data-testid="snapshot-node-right"] [data-skip-icon]')).toBeVisible();

  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByTestId("run-trigger-rule-join")).toBeVisible();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(page.getByTestId("run-trigger-rule-join")).toBeVisible();

  await page.goto(`/runs?tab=node-runs&dag_id=${dagId}`);
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  await nodePanel.getByLabel("Status filter").click();
  await expect(page.locator('[role="option"][data-value="skipped"]')).toContainText(/Skipped/);
  await page.locator('[role="option"][data-value="skipped"]').click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(nodePanel.getByTestId("node-runs-table-card")).toContainText("right");
  await expect(nodePanel.getByTestId("node-runs-table-card")).not.toContainText("left");

  expect(httpErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
