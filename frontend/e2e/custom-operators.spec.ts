import { expect, test, type Page } from "@playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { chooseSelect } from "./select";

const PLUGINS_DIR =
  process.env.E2E_PLUGINS_DIR ?? path.resolve(process.cwd(), "..", "plugins");

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function startNode() {
  return {
    id: "start",
    display_name: "Start",
    operator: "start",
    config: {},
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 40, y: 120 },
  };
}

function customDefinition(operator: string, config: Record<string, unknown>) {
  return {
    nodes: [
      startNode(),
      {
        id: "n2",
        display_name: "Echo",
        operator,
        config,
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 320, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

async function createTask(page: Page, name: string): Promise<number> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  return (await created.json()).id as number;
}

async function saveDraft(page: Page, dagId: number, definition: object) {
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);
}

async function publish(page: Page, dagId: number, definition: object) {
  const published = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition },
  });
  expect(published.status()).toBe(201);
}

test("custom plugin appears in the catalog, renders a schema form, runs, and filters", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const sourceName = `E2E echo source ${suffix}`;
  const source = await page.request.post("/api/data-sources", {
    data: {
      name: sourceName,
      jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
      driver: "postgresql",
      username: "orchestrator",
      password: "change-me",
    },
  });
  expect([200, 201]).toContain(source.status());
  const sourceId = (await source.json()).id as number;

  const dagId = await createTask(page, `E2E custom operator ${suffix}`);
  await saveDraft(page, dagId, customDefinition("example_echo", {}));

  await page.goto(`/tasks/${dagId}/design`);
  const paletteItem = page.getByTestId("operator-palette-item-example_echo");
  await expect(paletteItem).toBeVisible();
  await expect(paletteItem).toContainText("Example Echo");

  // Adding from the palette creates a node with the plugin id preserved.
  await paletteItem.click();
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await page.getByRole("button", { name: "Delete node" }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(2);

  await page.locator('.react-flow__node[data-id="n2"]').click();
  await expect(page.getByText("Plugin · Example Echo")).toBeVisible();
  await page.locator('#design-inspector [data-field="message"]').getByTestId("field-help-trigger").click();
  await expect(page.getByRole("tooltip")).toContainText("Supports {{ var }} templates.");
  await page.keyboard.press("Escape");

  await page.getByRole("textbox", { name: /^Message/ }).fill("e2e message");
  await page.getByRole("textbox", { name: /^Notes/ }).fill("first line\nsecond line");
  await page.getByRole("spinbutton", { name: /^Count/ }).fill("3");
  await page.getByRole("switch", { name: "Verbose" }).click();
  await chooseSelect(page.getByRole("combobox", { name: /^Mode/ }), "safe");
  await chooseSelect(
    page.getByRole("combobox", { name: /^Data source/ }),
    String(sourceId),
  );

  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByText("Draft saved", { exact: false })).toBeVisible({ timeout: 15_000 });

  await page.getByRole("button", { name: "Publish version" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Publish v\d+$/ }).click();
  await expect(page.getByText(/Published v\d+/)).toBeVisible({ timeout: 15_000 });

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await expect
    .poll(
      async () => (await (await page.request.get(`/api/runs/${runId}`)).json()).status,
      { timeout: 60_000 },
    )
    .toBe("success");

  const xcom = await (await page.request.get(`/api/runs/${runId}/xcom`)).json();
  const echo = (xcom.attempts as Array<Record<string, unknown>>).find(
    (row) => row.node_id === "n2",
  );
  expect(echo).toBeTruthy();
  const values = (echo?.xcom as { values?: Record<string, unknown> } | undefined)?.values;
  expect(values).toMatchObject({
    message: "e2e message",
    notes: "first line\nsecond line",
    count: "3",
    verbose: "true",
    mode: "safe",
    source: String(sourceId),
  });

  await page.goto("/runs?tab=node-runs");
  await chooseSelect(page.getByLabel("Operator filter"), "example_echo");
  const row = page.getByRole("row", { name: /Echo/ }).filter({ hasText: "example_echo" }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).not.toContainText("Unavailable");
});

test("a removed plugin degrades to a read-only missing node instead of a blank page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const missingOperator = `removed_plugin_${suffix.replaceAll("-", "_")}`;
  const pluginFile = path.join(PLUGINS_DIR, `${missingOperator}.py`);
  const pluginSource = `MANIFEST = {
    "id": "${missingOperator}",
    "label": "Removed Plugin",
    "category": "Examples",
    "description": "Temporary plugin removed after publish by E2E.",
    "kind": "standard",
    "params": [
        {"name": "legacy_mode", "label": "Legacy mode", "type": "string"},
        {"name": "threshold", "label": "Threshold", "type": "number"},
    ],
}


def run(params, ctx):
    return {"status": "ok"}
`;
  const definition = customDefinition(missingOperator, {
    legacy_mode: "strict",
    threshold: 5,
  });

  await mkdir(PLUGINS_DIR, { recursive: true });
  await writeFile(pluginFile, pluginSource, "utf8");
  let dagId: number;
  try {
    const loaded = await page.request.post("/api/admin/plugins/reload");
    expect(loaded.status()).toBe(200);

    dagId = await createTask(page, `E2E missing plugin ${suffix}`);
    await saveDraft(page, dagId, definition);
    // Publish before opening Design: publishing needs the design lease, which
    // the open designer would hold for this same admin session.
    await publish(page, dagId, definition);
  } finally {
    await rm(pluginFile, { force: true });
    await page.request
      .post("/api/admin/plugins/reload")
      .catch(() => undefined);
  }

  await page.goto(`/tasks/${dagId}/design`);
  const missingNode = page.getByTestId("operator-node-n2");
  await expect(missingNode).toBeVisible();
  await expect(missingNode).toContainText("Missing plugin");
  await expect(missingNode).toContainText(missingOperator);
  // The type line truncates a long operator id; its title keeps the full text.
  await expect(missingNode.locator(".operator-node__type")).toHaveAttribute(
    "title",
    `Missing plugin · ${missingOperator}`,
  );
  await missingNode.click();

  const panel = page.getByTestId("missing-operator-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Missing plugin");
  await expect(panel).toContainText("legacy_mode");
  await expect(page.getByRole("button", { name: "Delete node" })).toBeEnabled();

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await expect
    .poll(
      async () => (await (await page.request.get(`/api/runs/${runId}`)).json()).status,
      { timeout: 45_000 },
    )
    .toBe("failed");

  await page.goto(`/runs/${runId}`);
  const snapshot = page.getByTestId("snapshot-node-n2");
  await expect(snapshot).toBeVisible();
  await expect(snapshot).toContainText("Missing plugin");
  await expect(snapshot).toContainText(missingOperator);

  // A removed operator cannot be an option in the catalog-driven filter, but
  // its history must still render with the raw id and an unavailable badge.
  await page.goto("/runs?tab=node-runs");
  const row = page
    .getByRole("row", { name: /Echo/ })
    .filter({ hasText: missingOperator })
    .first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText("Unavailable");
});
