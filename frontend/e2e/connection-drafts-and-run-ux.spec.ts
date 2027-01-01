import { expect, test, type Page } from "@playwright/test";
import { chooseSelect } from "./select";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("drawer tests unsaved drafts without closing and updates JDBC URL hints by driver", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/connections");

  await page.getByTestId("new-connection-trigger").click();
  await page.getByRole("menuitem", { name: "Data source" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("New data source");
  await expect(dialog.getByText("Save the connection once to run a probe.")).toHaveCount(0);

  const testButton = dialog.getByRole("button", { name: "Test connection" });
  await expect(testButton).toBeEnabled();

  const hint = dialog.getByTestId("jdbc-url-hint");
  const jdbcInput = dialog.locator("label").filter({ hasText: "JDBC URL" }).locator("input");
  const driverSelect = dialog.locator("label").filter({ hasText: "Driver" }).locator("button").first();

  await expect(hint).toContainText("jdbc:postgresql://host:5432/dbname");
  await expect(jdbcInput).toHaveAttribute("placeholder", "jdbc:postgresql://host:5432/dbname");

  await chooseSelect(driverSelect, "oracle");
  await expect(hint).toContainText("jdbc:oracle:thin:@//host:1521/service");
  await expect(hint).toContainText("jdbc:oracle:thin:@host:1521:sid");
  await expect(jdbcInput).toHaveAttribute("placeholder", "jdbc:oracle:thin:@//host:1521/service");

  await chooseSelect(driverSelect, "mysql");
  await expect(hint).toContainText("jdbc:mysql://host:3306/dbname");
  await expect(jdbcInput).toHaveAttribute("placeholder", "jdbc:mysql://host:3306/dbname");

  await chooseSelect(driverSelect, "postgresql");
  await expect(hint).toContainText("jdbc:postgresql://host:5432/dbname");

  const name = `E2E connection draft ${Date.now()}`;
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await jdbcInput.fill("jdbc:postgresql://postgres:1/orchestrator");
  await dialog.getByRole("textbox", { name: "Username", exact: true }).fill("orchestrator");
  await dialog.locator('input[type="password"]').fill("change-me");

  // Wrong port fails inline and keeps the drawer open without saving.
  await testButton.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/Failed · \d+ ms/, { timeout: 30_000 });
  await expect(dialog.getByTestId("drawer-probe-error")).toBeVisible();

  // Fix port and test again without saving first.
  await jdbcInput.fill("jdbc:postgresql://postgres:5432/orchestrator");
  await testButton.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/Healthy · \d+ ms/, { timeout: 30_000 });

  // Create saves the verified connection.
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog).toBeHidden();

  await page.getByLabel("Search connections").fill(name);
  const row = page.getByRole("row", { name: new RegExp(name) });
  await expect(row).toBeVisible();

  // Edit drawer: change port to wrong one (drawer stays open, fails), restore port & test reusing stored password.
  await row.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(dialog).toContainText("Edit data source");
  await jdbcInput.fill("jdbc:postgresql://postgres:1/orchestrator");
  await testButton.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/Failed · \d+ ms/, { timeout: 30_000 });

  await jdbcInput.fill("jdbc:postgresql://postgres:5432/orchestrator");
  await testButton.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/Healthy · \d+ ms/, { timeout: 30_000 });
  await dialog.getByRole("button", { name: "Cancel" }).click();
});

test("tasks log console auto-expands nodes and shows bottom Run Artifacts download bar", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const name = `E2E connection artifacts ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 2 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const code = [
    "import os",
    "from pathlib import Path",
    "root = Path(os.environ['TASKOPS_RUN_DIR'])",
    "(root / 'summary.csv').write_text('k,v\\nlocal,ok\\n', encoding='utf-8')",
    "print('artifact-created-connection')",
  ].join("\n");

  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: {
      definition: {
        nodes: [
          {
            id: "start",
            display_name: "Start",
            operator: "start",
            config: {},
            position: { x: 40, y: 120 },
          },
          {
            id: "export",
            display_name: "make-artifact",
            operator: "python",
            config: { code },
            position: { x: 320, y: 120 },
          },
        ],
        edges: [{ source: "start", target: "export" }],
      },
    },
  });
  expect(version.status()).toBe(201);

  await page.goto(`/tasks/${dagId}`);
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Run task" }).click();

  await expect(page.getByText(/^Run \d+$/)).toBeVisible({ timeout: 20_000 });
  const runLabel = (await page.getByText(/^Run \d+$/).first().textContent()) ?? "";
  const runId = Number.parseInt(runLabel.replace("Run ", ""), 10);

  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe("success");

  // Nodes are automatically expanded without clicking Expand all.
  const exportBtn = page.getByRole("button", { name: /make-artifact/ });
  await expect(exportBtn).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".attempt-log").last()).toContainText("artifact-created-connection", {
    timeout: 30_000,
  });

  // Manual collapse is respected.
  await exportBtn.click();
  await expect(exportBtn).toHaveAttribute("aria-expanded", "false");

  // Bottom Run Artifacts download bar appears and serves exact bytes.
  const bar = page.getByTestId("console-artifacts-bar");
  await expect(bar).toBeVisible({ timeout: 20_000 });
  await expect(bar).toContainText("Run Artifacts");
  await expect(bar).toContainText("summary.csv");
  const link = bar.getByTestId("console-artifact-link");
  await expect(link).toHaveAttribute("href", `/api/runs/${runId}/artifacts/summary.csv`);
  const downloaded = await page.request.get(`/api/runs/${runId}/artifacts/summary.csv`);
  expect(downloaded.status()).toBe(200);
  expect(await downloaded.text()).toBe("k,v\nlocal,ok\n");
});

test("run snapshot diagram connects both true and false edges for boolean sql_branch", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const dsName = `E2E branch pg ${Date.now()}`;
  const ds = await page.request.post("/api/data-sources", {
    data: {
      name: dsName,
      jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
      driver: "postgresql",
      username: "orchestrator",
      password: "change-me",
    },
  });
  expect([200, 201]).toContain(ds.status());

  const dagName = `E2E sql_branch ${Date.now()}`;
  const dag = await page.request.post("/api/dags", {
    data: { name: dagName, concurrency: 2 },
  });
  expect(dag.status()).toBe(201);
  const dagId = (await dag.json()).id as number;

  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: {
      definition: {
        nodes: [
          {
            id: "start",
            display_name: "Start",
            operator: "start",
            config: {},
            position: { x: 40, y: 120 },
          },
          {
            id: "check",
            display_name: "Check SQL",
            operator: "sql_branch",
            config: {
              mode: "boolean",
              data_source: dsName,
              sql: "SELECT 1 = 1",
            },
            position: { x: 300, y: 120 },
          },
          {
            id: "yes",
            display_name: "True Path",
            operator: "bash",
            config: { command: "echo true-branch" },
            position: { x: 600, y: 40 },
          },
          {
            id: "no",
            display_name: "False Path",
            operator: "bash",
            config: { command: "echo false-branch" },
            position: { x: 600, y: 200 },
          },
        ],
        edges: [
          { source: "start", target: "check" },
          { source: "check", target: "yes", label: "true" },
          { source: "check", target: "no", label: "false" },
        ],
      },
    },
  });
  expect(version.status()).toBe(201);

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe("success");

  await page.goto(`/runs/${runId}`);
  const branchNode = page.getByTestId("snapshot-node-check");
  await expect(branchNode).toBeVisible({ timeout: 20_000 });
  await expect(branchNode).toHaveClass(/is-branch/);
  await expect(branchNode.locator('[data-handleid="true"]')).toHaveCount(1);
  await expect(branchNode.locator('[data-handleid="false"]')).toHaveCount(1);
  await expect(page.locator('.react-flow__edge[data-id="check->yes"]')).toHaveCount(1);
  await expect(page.locator('.react-flow__edge[data-id="check->no"]')).toHaveCount(1);
});
