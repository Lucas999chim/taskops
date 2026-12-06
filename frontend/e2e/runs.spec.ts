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

function chainDefinition() {
  const node = (id: string, label: string) => ({
    id,
    display_name: label,
    operator: "bash",
    config: { command: "true" },
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 0, y: 0 },
  });
  return {
    nodes: [node("start", "Start"), node("extract", "Extract"), node("load", "Load")],
    edges: [
      { source: "start", target: "extract" },
      { source: "extract", target: "load" },
    ],
    variables: [],
  };
}

test("Runs → Node Runs filters, selects all, previews, and clears a batch", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const name = `E2E node runs ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 10 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: chainDefinition() },
  });
  expect(version.status()).toBe(201);

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 40_000 },
    )
    .toBe("success");

  await page.goto("/runs?tab=node-runs");
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Node Runs" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Structured filters are applied server-side.
  await page.getByLabel("Task filter").selectOption(String(dagId));
  const rowChecks = page.getByRole("checkbox", { name: /^Select node / });
  const extractRow = page.getByRole("checkbox", {
    name: `Select node Extract in run ${runId}`,
  });
  const loadRow = page.getByRole("checkbox", {
    name: `Select node Load in run ${runId}`,
  });
  await expect(rowChecks).toHaveCount(3);
  await expect(extractRow).toBeVisible();

  await page.getByLabel("Node filter").fill("Load");
  await expect(loadRow).toBeVisible();
  await expect(extractRow).toHaveCount(0);
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(rowChecks.first()).toBeVisible();
  await page.getByLabel("Task filter").selectOption(String(dagId));
  await expect(extractRow).toBeVisible();
  await expect(rowChecks).toHaveCount(3);

  // Select everything on the page.
  await page
    .getByRole("checkbox", { name: "Select all node runs on this page" })
    .check();
  await expect(rowChecks).toHaveCount(3);
  for (const checkbox of await rowChecks.all()) {
    await expect(checkbox).toBeChecked();
  }
  await expect(page.getByText("3 selected")).toBeVisible();

  // Preview comes from the dry-run response before anything mutates.
  await page.getByRole("button", { name: "Clear with downstream" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Will affect 1 run and clear 3 nodes (expanded from 3 selected).",
  );
  await dialog.getByRole("button", { name: "Clear nodes" }).click();

  await expect(
    page.getByRole("status").filter({ hasText: "Cleared 3 nodes across 1 run." }),
  ).toBeVisible();

  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 40_000 },
    )
    .toBe("success");

  // The Task Runs tab keeps the same page title and its own structured bar.
  await page.getByRole("tab", { name: "Task Runs" }).click();
  await expect(page).toHaveURL(/\/runs$/);
  await expect(page.getByLabel("Task filter")).toBeVisible();
  await expect(page.getByLabel("Status filter")).toBeVisible();
});
