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
  start: { x: 0, y: 120 },
  py_file: { x: 220, y: 120 },
  gate: { x: 440, y: 120 },
  left: { x: 660, y: 40 },
  right: { x: 660, y: 220 },
};

function definition() {
  const node = (
    id: string,
    operator: string,
    config: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    display_name: id,
    operator,
    config,
    pass_output_to_downstream: false,
    inputs: [],
    position: POSITIONS[id] ?? { x: 0, y: 0 },
    ...extra,
  });
  return {
    nodes: [
      node("start", "start", {}),
      node(
        "py_file",
        "python",
        { mode: "file", script: "e2e/file_mode.py", args: ["--e2e"] },
        { pass_output_to_downstream: true },
      ),
      node("gate", "python_branch", {
        mode: "file",
        script: "e2e/branch_mode.py",
      }),
      node("left", "bash", { command: "echo left" }),
      node("right", "bash", { command: "echo right" }),
    ],
    edges: [
      { source: "start", target: "py_file" },
      { source: "py_file", target: "gate" },
      { source: "gate", target: "left" },
      { source: "gate", target: "right" },
    ],
    variables: [],
  };
}

test("python Script file and Python Branch run, prune, and render in both themes", async ({
  page,
}) => {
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
    data: { name: `E2E python operators ${Date.now()}`, concurrency: 4 },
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
  expect(rows.get("gate")).toMatchObject({
    status: "success",
    selected_nodes: ["left"],
  });
  expect(rows.get("left")).toMatchObject({ status: "success" });
  expect(rows.get("right")).toMatchObject({ status: "skipped" });

  const xcom = await (await page.request.get(`/api/runs/${runId}/xcom`)).json();
  const py = (xcom.attempts as Array<Record<string, unknown>>).find(
    (row) => row.node_id === "py_file",
  );
  expect(py).toBeTruthy();
  expect(JSON.stringify(py?.xcom)).toContain("file_mode");

  // Design studio: both operators expose the new Script file controls.
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.getByTestId("operator-palette")).toBeVisible();
  await page.getByRole("button", { name: "Auto-layout" }).click();
  await page.locator(".react-flow__node").filter({ hasText: "py_file" }).click();
  await expect(page.getByText("Execution mode")).toBeVisible();
  await expect(page.getByRole("textbox", { name: /Script file/ })).toHaveValue(
    "e2e/file_mode.py",
  );
  await expect(page.getByText("Arguments", { exact: true })).toBeVisible();

  await page.locator(".react-flow__node").filter({ hasText: "gate" }).click();
  await expect(page.getByText("Python Branch", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Direct downstream ids you can copy:")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy left" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy right" })).toBeVisible();

  // Run detail: the skipped child and the branch decision are visible.
  await page.goto(`/runs/${runId}`);
  await expect(page.getByText("Python Branch").first()).toBeVisible();
  await expect(page.getByText("Skipped").first()).toBeVisible();
  await expect(page.locator('[data-testid="snapshot-node-right"] [data-skip-icon]')).toBeVisible();
  await page.locator(".react-flow__node").filter({ hasText: "gate" }).click();
  await expect(page.getByText(/branch selected \["left"\]/)).toBeVisible();

  // Both themes keep the new nodes readable.
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByText("Python Branch").first()).toBeVisible();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(page.getByText("Python Branch").first()).toBeVisible();

  expect(httpErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("TaskSkipException skips nodes, propagates trigger rules, and filters in Node Runs", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const name = `E2E python skip ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 4 },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const node = (
    id: string,
    operator: string,
    config: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    display_name: id,
    operator,
    config,
    inputs: [],
    ...extra,
  });
  const published = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: {
      definition: {
        nodes: [
          node("start", "start", {}),
          node(
            "skip",
            "python",
            {
              code: "from taskops import TaskSkipException\nraise TaskSkipException('no data')\n",
              max_retries: 3,
            },
            { pass_output_to_downstream: false },
          ),
          node("downstream", "bash", { command: "true" }),
          node("cleanup", "bash", { command: "true" }, { trigger_rule: "all_done" }),
        ],
        edges: [
          { source: "start", target: "skip" },
          { source: "skip", target: "downstream" },
          { source: "skip", target: "cleanup" },
        ],
      },
    },
  });
  expect(published.status(), await published.text()).toBe(201);

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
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
  expect(rows.get("skip")).toMatchObject({ status: "skipped" });
  expect(rows.get("downstream")).toMatchObject({ status: "skipped" });
  expect(rows.get("cleanup")).toMatchObject({ status: "success" });
  expect((body.attempts as Array<{ node_id: string | null }>).filter((row) => row.node_id === "skip")).toHaveLength(1);

  await page.goto(`/runs/${runId}`);
  const skippedNode = page.locator('[data-testid="snapshot-node-skip"]');
  await expect(skippedNode).toContainText(/Skipped/);
  await expect(skippedNode).toHaveClass(/is-run-skipped/);
  await expect(skippedNode.locator("[data-skip-icon]")).toBeVisible();
  await expect(page.locator('[data-testid="snapshot-node-downstream"]')).toContainText(/Skipped/);
  await expect(page.locator('[data-testid="snapshot-node-cleanup"]')).toContainText(/Succeeded/);

  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(skippedNode).toContainText(/Skipped/);
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  await page.goto(`/runs?tab=node-runs&dag_id=${dagId}`);
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  await nodePanel.getByLabel("Status filter").click();
  await page.locator('[role="option"][data-value="skipped"]').click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(nodePanel.locator('[data-testid="node-runs-table-card"] tbody tr')).toHaveCount(2);
  await expect(nodePanel.getByTestId("node-runs-table-card")).toContainText("skip");
  await expect(nodePanel.getByTestId("node-runs-table-card")).toContainText("downstream");
  await expect(nodePanel.getByTestId("node-runs-table-card")).not.toContainText("cleanup");

  await page.goto("/operator-guide?operator=python");
  await expect(page.getByText("from taskops import TaskSkipException").first()).toBeVisible();
});
