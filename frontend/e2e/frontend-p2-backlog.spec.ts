import { expect, test, type APIResponse, type Locator, type Page } from "@playwright/test";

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

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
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

function twoStepDefinition() {
  return {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }, { display_name: "Start" }),
      node("job", "bash", { command: "echo hello" }, { x: 320, y: 120 }, { display_name: "Job" }),
    ],
    edges: [{ source: "start", target: "job" }],
    variables: [],
  };
}

async function expectNoHorizontalOverflow(page: Page, container: Locator, label: string) {
  const sizes = await container.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(sizes.scrollWidth, `${label} horizontal overflow`).toBeLessThanOrEqual(
    sizes.clientWidth + 1,
  );
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(pageOverflow, `${label} page horizontal overflow`).toBeLessThanOrEqual(1);
}

async function expectComfortableWidth(locator: Locator, minimum: number, label: string) {
  const box = await locator.boundingBox();
  expect(box, `${label} should have a bounding box`).not.toBeNull();
  if (!box) return;
  expect(box.width, `${label} width`).toBeGreaterThanOrEqual(minimum);
}

test("branch inspector stacks fields and hints without narrow squeezing", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E branch layout ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = {
    nodes: [
      node("n1", "start", {}, { x: 40, y: 80 }, { display_name: "Start" }),
      node("n2", "bash", { command: "echo middle" }, { x: 240, y: 60 }, { display_name: "Middle" }),
      node("n3", "bash", { command: "echo side" }, { x: 240, y: 220 }, { display_name: "Side" }),
      node(
        "n4",
        "branch",
        {
          left_node: "n3",
          left_field: "",
          op: "==",
          right_kind: "bool",
          right: true,
        },
        { x: 520, y: 130 },
        { display_name: "Route" },
      ),
    ],
    edges: [
      { source: "n1", target: "n2" },
      { source: "n2", target: "n4" },
      { source: "n1", target: "n3" },
    ],
    variables: [],
  };
  expect(
    (
      await page.request.put(`/api/dags/${dagId}/draft`, {
        data: { definition },
      })
    ).status(),
  ).toBe(200);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await page.getByTestId("operator-node-n4").click();

  const inspector = page.locator("#design-inspector");
  await expect(page.getByTestId("branch-not-upstream-hint")).toBeVisible();
  await expect(page.getByTestId("branch-no-xcom-hint")).toBeVisible();

  // Trigger validation so the required-field and branch-edge errors render too.
  await page.getByRole("button", { name: "Publish version" }).click();
  await expect(
    inspector.getByText("Output field must be a valid field name.", { exact: true }),
  ).toBeVisible();
  await expect(
    inspector.getByText("Connect both true and false branches.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("branch-not-upstream-hint")).toBeVisible();
  await expect(page.getByTestId("branch-no-xcom-hint")).toBeVisible();

  const fields = ["left_node", "left_field", "op", "right"];
  for (const field of fields) {
    const fieldLocator = inspector.locator(`[data-field="${field}"]`);
    await expectComfortableWidth(fieldLocator, 250, `1280 field ${field}`);
    await expectComfortableWidth(
      fieldLocator.locator('[role="combobox"], input').first(),
      230,
      `1280 control ${field}`,
    );
  }
  for (const testId of ["branch-not-upstream-hint", "branch-no-xcom-hint"]) {
    const hint = page.getByTestId(testId);
    await expectComfortableWidth(hint, 250, `1280 ${testId}`);
    const box = await hint.boundingBox();
    expect(box?.height ?? 999, `1280 ${testId} should wrap naturally`).toBeLessThan(120);
    const fits = await hint.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(fits.scrollWidth, `1280 ${testId} text overflow`).toBeLessThanOrEqual(
      fits.clientWidth + 1,
    );
  }
  const fieldBoxes = await Promise.all(
    fields.map((field) => inspector.locator(`[data-field="${field}"]`).boundingBox()),
  );
  for (let index = 1; index < fieldBoxes.length; index += 1) {
    expect(fieldBoxes[index]?.y ?? 0, `${fields[index]} stacks below ${fields[index - 1]}`).toBeGreaterThan(
      fieldBoxes[index - 1]?.y ?? 0,
    );
  }
  await expectNoHorizontalOverflow(page, inspector, "1280 inspector");

  // Phone viewport keeps every branch control and callout readable too.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await page.getByTestId("operator-node-n4").click();
  const mobileInspector = page.locator("#design-inspector");
  await expect(mobileInspector).toBeVisible();
  for (const field of fields) {
    await expectComfortableWidth(
      mobileInspector.locator(`[data-field="${field}"]`),
      280,
      `390 field ${field}`,
    );
  }
  for (const testId of ["branch-not-upstream-hint", "branch-no-xcom-hint"]) {
    await expectComfortableWidth(page.getByTestId(testId), 280, `390 ${testId}`);
  }
  await expectNoHorizontalOverflow(page, mobileInspector, "390 inspector");
});

test("unpublished task Run tab shows a neutral state and real failures stay retryable", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const unpublished = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E unpublished run ${Date.now()}`, concurrency: 1 },
    }),
  );
  await page.goto(`/tasks/${unpublished.id}`);
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  const info = page.getByRole("alert").filter({ hasText: "No published version yet" });
  await expect(info).toBeVisible();
  await expect(info).toContainText("Publish a version in Design before running this task.");
  await expect(page.getByText("No published version yet", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Inputs could not be loaded")).toHaveCount(0);
  await expect(page.getByText("No inputs. This task runs with its published defaults.")).toHaveCount(0);
  const runSection = page.locator('section[aria-label="Run parameters"]');
  await expect(runSection.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await expect(runSection.getByRole("button", { name: "Run task" })).toBeDisabled();

  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E retry run ${Date.now()}`, concurrency: 1 },
    }),
  );
  const publishedDefinition = {
    nodes: [
      node(
        "start",
        "start",
        {},
        { x: 40, y: 120 },
        {
          display_name: "Start",
          inputs: [{ name: "greeting", type: "string", required: true, sensitive: false }],
        },
      ),
      node("job", "bash", { command: "echo hi" }, { x: 320, y: 120 }, { display_name: "Job" }),
    ],
    edges: [{ source: "start", target: "job" }],
    variables: [],
  };
  await json(
    await page.request.post(`/api/dags/${created.id}/versions`, {
      data: { definition: publishedDefinition },
    }),
  );

  let versionCalls = 0;
  let schemaCalls = 0;
  await page.route(`**/api/dags/${created.id}/versions`, async (route) => {
    versionCalls += 1;
    if (versionCalls === 1) {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Versions unavailable" }),
      });
      return;
    }
    await route.continue();
  });
  await page.route(`**/api/dags/${created.id}/input-schema*`, async (route) => {
    schemaCalls += 1;
    if (schemaCalls === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Schema unavailable" }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto(`/tasks/${created.id}`);
  const retrySection = page.locator('section[aria-label="Run parameters"]');
  await expect(retrySection.getByText("Inputs could not be loaded")).toBeVisible();
  await expect(retrySection.getByText("Versions unavailable")).toBeVisible();
  await expect.poll(() => versionCalls).toBe(1);
  expect(schemaCalls).toBe(0);

  await retrySection.getByRole("button", { name: "Retry" }).click();
  await expect(retrySection.getByText("Schema unavailable")).toBeVisible();
  await expect.poll(() => versionCalls).toBe(2);
  await expect.poll(() => schemaCalls).toBe(1);

  await retrySection.getByRole("button", { name: "Retry" }).click();
  await expect(retrySection.getByText("Inputs could not be loaded")).toHaveCount(0);
  await expect(retrySection.getByRole("combobox", { name: "Version" })).toContainText("v1 (Active)");
  await expect(retrySection.locator("label").filter({ hasText: "greeting" })).toBeVisible();
  await expect.poll(() => versionCalls).toBe(3);
  await expect.poll(() => schemaCalls).toBe(2);
});

test("read-only versions guide users back to Draft before enabling XCom", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E readonly xcom ${Date.now()}`, concurrency: 1 },
    }),
  );
  const definition = {
    nodes: [
      node("n1", "start", {}, { x: 40, y: 120 }, { display_name: "Start" }),
      node(
        "n2",
        "bash",
        { command: "echo no-xcom" },
        { x: 240, y: 60 },
        { display_name: "No XCom", pass_output_to_downstream: false },
      ),
      node(
        "n3",
        "sql_execute",
        { data_source: "warehouse", sql: "SELECT 1", fetch_mode: "scalar" },
        { x: 240, y: 220 },
        { display_name: "Query", pass_output_to_downstream: false },
      ),
      node(
        "n4",
        "branch",
        {
          left_node: "n2",
          left_field: "ok",
          op: "==",
          right_kind: "bool",
          right: true,
        },
        { x: 520, y: 120 },
        { display_name: "Route" },
      ),
      node("n5", "empty", {}, { x: 800, y: 40 }, { display_name: "True side" }),
      node("n6", "empty", {}, { x: 800, y: 200 }, { display_name: "False side" }),
    ],
    edges: [
      { source: "n1", target: "n2" },
      { source: "n2", target: "n3" },
      { source: "n2", target: "n4" },
      { source: "n4", target: "n5", label: "true" },
      { source: "n4", target: "n6", label: "false" },
    ],
    variables: [],
  };
  const version = await json(
    await page.request.post(`/api/dags/${created.id}/versions`, {
      data: { definition },
    }),
  );

  await page.goto(`/tasks/${created.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);
  await chooseSelect(page.getByLabel("Version"), `v${version.version} (Active)`);
  await expect(page.getByText(`Viewing v${version.version} (Read-only)`)).toBeVisible();

  await page.getByTestId("operator-node-n4").click();
  await expect(page.getByTestId("branch-no-xcom-hint")).toHaveText(
    "This node does not share output yet. Switch back to Draft and turn on 'Share output (XCom)' on that node so this branch can read its value.",
  );
  await expect(page.getByTestId("branch-not-upstream-hint")).toHaveCount(0);

  await page.getByTestId("operator-node-n3").click();
  await expect(page.getByTestId("sql-execute-xcom-hint")).toHaveText(
    "Share output (XCom) is off for this node. Switch back to Draft to enable it in the Advanced tab so downstream nodes can read this result.",
  );
  await expect(page.getByRole("button", { name: "Enable XCom" })).toHaveCount(0);

  await page.getByRole("button", { name: "Back to Draft" }).click();
  await expect(page.getByText(`Viewing v${version.version} (Read-only)`)).toHaveCount(0);
  await page.getByTestId("operator-node-n3").click();
  await expect(page.getByTestId("sql-execute-xcom-hint")).toContainText(
    "Enable 'Share output with downstream nodes (XCom)' in the Advanced tab so downstream nodes can read this result",
  );
  await expect(page.getByRole("button", { name: "Enable XCom" })).toBeVisible();
  await page.getByTestId("operator-node-n4").click();
  await expect(page.getByTestId("branch-no-xcom-hint")).toHaveText(
    "This node does not share output yet. Turn on 'Share output (XCom)' on that node so this branch can read its value.",
  );
});

test("operator palette exposes one matching toggle before and after hydration", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E palette a11y ${Date.now()}`, concurrency: 1 },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${created.id}/draft`, {
      data: { definition: twoStepDefinition() },
    }),
  );
  const storageState = await page.context().storageState();
  const origin = new URL(page.url()).origin;

  // No-JS SSR: the narrow viewport exposes only the collapsed expand toggle.
  for (const viewport of [
    { width: 390, height: 844, expanded: false },
    { width: 1280, height: 800, expanded: true },
  ]) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      javaScriptEnabled: false,
      storageState,
    });
    const ssrPage = await context.newPage();
    await ssrPage.goto(`${origin}/tasks/${created.id}/design`);
    const palette = ssrPage.getByTestId("operator-palette");
    await expect(palette).toBeVisible();
    const collapse = palette.locator(".operator-palette__toggle--collapse");
    const expand = palette.locator(".operator-palette__toggle--expand");
    if (viewport.expanded) {
      await expect(collapse).toBeVisible();
      await expect(collapse).toHaveAttribute("aria-label", "Collapse operator palette");
      await expect(collapse).toHaveAttribute("aria-expanded", "true");
      await expect(expand).toBeHidden();
      await expect(expand).toHaveAttribute("aria-label", "Expand operator palette");
      await expect(expand).toHaveAttribute("aria-expanded", "false");
    } else {
      await expect(expand).toBeVisible();
      await expect(expand).toHaveAttribute("aria-label", "Expand operator palette");
      await expect(expand).toHaveAttribute("aria-expanded", "false");
      await expect(collapse).toBeHidden();
      await expect(collapse).toHaveAttribute("aria-label", "Collapse operator palette");
      await expect(collapse).toHaveAttribute("aria-expanded", "true");
    }
    await expect(palette.locator(".operator-palette__toggle:visible")).toHaveCount(1);
    await expect(ssrPage.getByRole("button", { name: /operator palette$/ })).toHaveCount(1);
    const box = await palette.boundingBox();
    expect(box?.width ?? 999).toBeLessThanOrEqual(viewport.expanded ? 200 : 48);
    await context.close();
  }

  // Hydrated narrow viewport: expand, focus handoff, and collapse again.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/tasks/${created.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  const palette = page.getByTestId("operator-palette");
  const collapse = palette.locator(".operator-palette__toggle--collapse");
  const expand = palette.locator(".operator-palette__toggle--expand");
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(collapse).toBeHidden();
  await expect(palette.locator(".operator-palette__toggle:visible")).toHaveCount(1);
  await expand.click();
  await expect(collapse).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toBeHidden();
  await expect(collapse).toBeFocused();
  await expect(palette.locator(".operator-palette__toggle:visible")).toHaveCount(1);
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 0).toBeGreaterThan(180);
  await collapse.click();
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(collapse).toBeHidden();
  await expect(expand).toBeFocused();
  await expect(palette.locator(".operator-palette__toggle:visible")).toHaveCount(1);
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 0).toBeLessThanOrEqual(48);

  // Hydrated desktop viewport: collapse, focus handoff, and expand again.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/tasks/${created.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await expect(collapse).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toBeHidden();
  await expect(palette.locator(".operator-palette__toggle:visible")).toHaveCount(1);
  await collapse.click();
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(collapse).toBeHidden();
  await expect(expand).toBeFocused();
  await expect(palette.locator(".operator-palette__toggle:visible")).toHaveCount(1);
  await expand.click();
  await expect(collapse).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toBeHidden();
  await expect(collapse).toBeFocused();
});
