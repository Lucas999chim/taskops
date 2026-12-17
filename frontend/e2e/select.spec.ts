import { expect, test, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const DATA_SOURCES_DELAY_MS = 1400;

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function node(
  id: string,
  operator: string,
  config: Record<string, unknown>,
  position: { x: number; y: number },
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    display_name: id,
    operator,
    config,
    pass_output_to_downstream: false,
    inputs: [],
    position,
    ...extra,
  };
}

test("chooseSelect waits on a busy ResourceSelect and picks the matching data-value after a delayed response", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const created = await page.request.post("/api/dags", {
    data: { name: `E2E delayed select ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = {
    nodes: [
      node("start", "start", {}, { x: 20, y: 20 }),
      node(
        "job",
        "sql_execute",
        { data_source: "legacy", sql: "SELECT 1" },
        { x: 200, y: 20 },
      ),
    ],
    edges: [{ source: "start", target: "job" }],
    variables: [],
  };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status(), await draft.text()).toBe(200);

  await page.route("**/api/data-sources", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, DATA_SOURCES_DELAY_MS));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        // A colliding label: "target" is both this option's name and the real
        // option's data-value below.
        { id: 41, name: "target" },
        { id: "target", name: "True source" },
      ]),
    });
  });

  const dataSourcesRequested = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/api/data-sources" &&
      request.method() === "GET",
  );
  await page.goto(`/tasks/${dagId}/design`);
  await dataSourcesRequested;
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.getByTestId("operator-node-job").click();

  const field = page.locator('#design-inspector [data-field="data_source"]');
  const dataSource = field.getByRole("combobox");
  await expect(dataSource).toBeVisible();
  // The saved fallback option is present while loading; the field must not
  // claim there are no connections before the delayed list lands.
  await expect(field).not.toContainText("No connections yet");

  const choosing = chooseSelect(dataSource, "target");
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("select-loading")).toContainText("Loading…");
  await choosing;

  // The exact data-value option wins over the colliding label option.
  await expect(dataSource).toHaveValue("True source");
  await expect(page.getByRole("listbox")).toHaveCount(0);
});
