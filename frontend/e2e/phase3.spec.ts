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
        config: { command: "echo phase3 audit" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

test("connections use one slide-over sheet and report probe health and latency", async ({ page }) => {
  await signIn(page);
  await page.goto("/connections");

  await page.getByRole("button", { name: "New data source" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toHaveCount(1);
  await expect(sheet).toContainText("New data source");
  await expect(page.getByRole("button", { name: "Test connection" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toBeHidden();

  await page.getByRole("tab", { name: "Hosts" }).click();
  await page.getByRole("button", { name: "New host" }).click();
  await expect(page.getByRole("dialog")).toContainText("New host");
  await page.getByRole("button", { name: "Cancel" }).click();

  const name = `E2E phase3 source ${Date.now()}`;
  const created = await page.request.post("/api/data-sources", {
    data: {
      name,
      jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
      driver: "postgresql",
      username: "orchestrator",
      password: "change-me",
    },
  });
  expect([200, 201]).toContain(created.status());

  await page.reload();
  await page.getByRole("tab", { name: "Data sources" }).click();
  await page.getByLabel("Search data sources").fill(name);
  const row = page.getByRole("row", { name: new RegExp(name) });
  await expect(row).toContainText("Not tested");
  await row.getByRole("button", { name: "Test" }).click();
  await expect(row).toContainText(/Healthy · \d+ ms/, { timeout: 30_000 });

  await row.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByRole("dialog")).toContainText("Edit data source");
  await expect(page.getByRole("dialog")).toContainText(/Healthy · \d+ ms/);
  await page.getByRole("dialog").getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("dialog")).toContainText(/Healthy · \d+ ms/, { timeout: 30_000 });
  await page.getByRole("button", { name: "Cancel" }).click();
});

test("admin splits into four sections and shows the one-time API secret card", async ({ page }) => {
  await signIn(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/admin");

  for (const label of [
    "Users",
    "Teams",
    "Roles",
    "Folders",
    "Appearance",
    "API Clients",
    "API Docs",
    "Plugins",
    "System Health",
  ]) {
    await expect(page.getByRole("tab", { name: label })).toBeVisible();
  }
  await expect(page.getByRole("tab", { name: "LDAP Mapping" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Identities" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Branding" })).toHaveCount(0);

  await page.getByRole("tab", { name: "Users" }).click();
  await expect(page.getByRole("heading", { name: "Users directory" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "LDAP Allowlist" })).toBeVisible();

  await page.getByRole("tab", { name: "API Clients" }).click();
  const clientName = `E2E client ${Date.now()}`;
  await page.getByRole("button", { name: "+ Create service account" }).click();
  await page.getByLabel("Service account name").fill(clientName);
  await page.getByRole("button", { name: "Create service account", exact: true }).click();
  await expect(page.getByText(`Secret created for ${clientName}`)).toBeVisible();
  await expect(page.getByText(/cannot be viewed again/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy Client secret" })).toBeVisible();
  await page.getByRole("button", { name: "Copy Client secret" }).click();
  await expect(page.getByRole("button", { name: "Copy Client secret" })).toContainText("Copied");
  await page.getByRole("button", { name: "I saved it" }).click();
  await expect(page.getByText(`Secret created for ${clientName}`)).toBeHidden();

  await page.getByRole("tab", { name: "System Health" }).click();
  await expect(page.getByText("API is reachable")).toBeVisible({ timeout: 20_000 });
});

test("audit filters the page, expands detail JSON, and separates purge as a danger action", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase3 audit ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: twoStepDefinition() },
  });
  expect(version.status()).toBe(201);
  const versionId = (await version.json()).id as number;
  const trigger = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(trigger.status()).toBe(201);
  const runId = (await trigger.json()).id as number;

  await page.goto("/audit");
  await expect(page.getByLabel("Filter by actor")).toBeVisible();
  await expect(page.getByLabel("Filter by action")).toBeVisible();

  await page.getByLabel("Search audit entries").fill(String(runId));
  await expect(page.getByText(`Run ${runId}`)).toBeVisible({ timeout: 20_000 });

  const row = page.getByRole("row").filter({ hasText: `Run ${runId}` });
  await expect(row).toContainText("Trigger");
  await row.getByRole("button", { name: "Expand detail" }).click();
  await expect(row.locator("pre")).toBeVisible();
  await expect(row.locator("pre")).toContainText("dag_version_id");
  await expect(row.getByRole("button", { name: "Copy detail" })).toBeVisible();
  await row.getByRole("button", { name: "Collapse detail" }).click();
  await expect(row.locator("pre")).toBeHidden();

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByText("Danger zone: purge history")).toBeVisible();
  await page.getByLabel("Cutoff time").fill("2020-01-01 00:00");
  await page.getByRole("button", { name: "Purge audit entries" }).click();
  await expect(page.getByText("Permanently purge audit entries?")).toBeVisible();
  await expect(page.getByText(/cannot be undone/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
});
