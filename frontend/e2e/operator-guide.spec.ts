import { expect, test, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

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

async function createDraftTask(page: Page, name: string, definition: object): Promise<number> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 1 },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status(), await draft.text()).toBe(200);
  return dagId;
}

function guideDefinition() {
  return {
    nodes: [
      node("start", "start", {}, { x: 20, y: 20 }),
      node("n_bash", "bash", { command: "echo hello" }, { x: 190, y: 20 }, {
        display_name: "Load data",
        pass_output_to_downstream: true,
      }),
      node(
        "n_sql",
        "sql_execute",
        { data_source: "warehouse", sql: "SELECT 1", fetch_mode: "scalar" },
        { x: 360, y: 20 },
        { display_name: "SQL step" },
      ),
      node(
        "n_sensor",
        "sftp_sensor",
        {
          host: "edge",
          remote_path: "/incoming",
          match_pattern: "*.csv",
          poke_interval_seconds: 30,
        },
        { x: 190, y: 150 },
        { display_name: "Wait for file" },
      ),
      node("n_plugin", "example_echo", {}, { x: 360, y: 150 }, {
        display_name: "Plugin echo",
      }),
      node("n_missing", "removed_plugin_x", { legacy_mode: "strict" }, { x: 190, y: 280 }, {
        display_name: "Removed plugin",
      }),
    ],
    edges: [
      { source: "start", target: "n_bash" },
      { source: "n_bash", target: "n_sql" },
      { source: "n_sql", target: "n_sensor" },
    ],
    variables: [],
  };
}

test("inspector guide drawer follows the tab, node selection, plugins, and read-only mode", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page);

  const dagId = await createDraftTask(
    page,
    `E2E guide drawer ${Date.now()}`,
    guideDefinition(),
  );
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);

  const drawer = page.getByTestId("operator-guide-drawer");
  const guideButton = page.getByRole("button", { name: "? Guide", exact: true });

  // Config tab -> This operator.
  await page.getByTestId("operator-node-n_bash").click();
  await expect(page.getByRole("tab", { name: "Config" })).toBeVisible();
  await expect(guideButton).toBeEnabled();
  await guideButton.click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "This operator" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(drawer.getByRole("heading", { name: "Bash", level: 2 })).toBeVisible();
  await expect(drawer.getByTestId("guide-param-command")).toContainText("Command");
  await expect(drawer.getByTestId("guide-example").first()).toContainText("XCOM");

  const copyButton = drawer.getByTestId("guide-copy-button").first();
  await copyButton.click();
  await expect(copyButton).toContainText("Copied");

  // Close the overlay, switch the inspector to Advanced, then reopen from there.
  await drawer.getByRole("button", { name: "Close operator guide" }).click();
  await expect(drawer).toBeHidden();
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();
  await guideButton.click();
  await expect(drawer.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("For Bash");
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText(
    "Keep working directory",
  );
  await expect(drawer).toContainText("24 hours");
  await expect(drawer).not.toContainText("OPERATOR_TIMEOUT_MAX_SECONDS");
  await expect(drawer).not.toContainText("first_started_at");

  // Selecting another node while open updates the content and keeps the Advanced tab.
  await page.getByTestId("operator-node-n_sql").click();
  await expect(drawer.getByRole("heading", { name: "SQL Execute", level: 2 })).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("For SQL Execute");
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("first_row");

  // Placeholders & Rules tab also stays put across node switches and updates the note.
  await drawer.getByRole("tab", { name: "Placeholders & Rules" }).click();
  await expect(drawer.getByTestId("guide-operator-placeholder-notes")).toContainText(
    "For SQL Execute",
  );
  await expect(drawer).toContainText("Trigger rules comparison");
  await page.getByTestId("operator-node-n_sensor").click();
  await expect(drawer.getByRole("heading", { name: "SFTP Sensor", level: 2 })).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "Placeholders & Rules" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(drawer.getByTestId("guide-operator-placeholder-notes")).toContainText(
    "For SFTP Sensor",
  );
  await expect(drawer.getByTestId("guide-operator-placeholder-notes")).toContainText("match_pattern");

  await drawer.getByRole("tab", { name: "Advanced" }).click();
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("For SFTP Sensor");
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("total wait");
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("matched_path");

  // Streamlined layout order in the drawer: Quick example above Parameters, Notes & limits collapsed by default.
  await drawer.getByRole("tab", { name: "This operator" }).click();
  const drawerOrder = await drawer.evaluate((el) => {
    const ex = el.querySelector('[data-testid="guide-quick-examples"]');
    const params = el.querySelector('[data-testid="guide-parameters-section"]');
    const notes = el.querySelector<HTMLDetailsElement>('[data-testid="guide-notes-limits"]');
    return {
      exampleBeforeParams: Boolean(
        ex && params && ex.compareDocumentPosition(params) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
      notesCollapsed: Boolean(notes && !notes.open),
    };
  });
  expect(drawerOrder.exampleBeforeParams).toBe(true);
  expect(drawerOrder.notesCollapsed).toBe(true);
  await drawer.getByTestId("guide-notes-limits").locator("summary").click();
  await expect(drawer.getByTestId("guide-notes-limits")).toHaveAttribute("open", "");
  await drawer.getByTestId("guide-notes-limits").locator("summary").click();
  await expect(drawer.getByTestId("guide-notes-limits")).not.toHaveAttribute("open", "");

  // Open full guide deep-links to the same operator.
  await drawer.getByRole("link", { name: "Open full guide" }).click();
  await expect(page).toHaveURL(/\/operator-guide\?operator=sftp_sensor$/);
  await expect(page.getByTestId("guide-operator-detail")).toContainText("SFTP Sensor");
  await expect(page.getByTestId("guide-operator-detail")).toContainText("matched_path");

  // Custom plugin shows manifest description and its own parameters without errors.
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);
  await page.getByTestId("operator-node-n_plugin").click();
  await guideButton.click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("heading", { name: "Example Echo", level: 2 })).toBeVisible();
  await expect(drawer).toContainText("Custom plugin");
  await expect(drawer).toContainText("Echoes its parameters into XCom. Safe, side-effect free.");
  await expect(drawer.getByTestId("guide-param-message")).toContainText("A short one-line value.");
  await expect(drawer.getByTestId("guide-param-message")).toContainText("required");
  await expect(drawer.getByTestId("guide-param-message")).toContainText("string");
  await expect(drawer.getByTestId("guide-param-count")).toContainText("Count");
  await expect(drawer.getByTestId("guide-param-count")).toContainText("number");
  await expect(drawer.getByTestId("guide-param-mode")).toContainText("fast, safe");
  await expect(drawer.getByTestId("guide-param-source")).toContainText("data_source");
  await drawer.getByRole("tab", { name: "Advanced" }).click();
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText("For Example Echo");
  await expect(drawer).toContainText("XCom");
  await expect(drawer).not.toContainText("Share output (XCom)");

  // Removed plugin degrades to a friendly fallback; the open drawer updates in place.
  await page.getByTestId("operator-node-n_missing").click();
  await expect(drawer.getByRole("heading", { name: "Plugin unavailable", level: 2 })).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toContainText(
    "For Plugin unavailable",
  );
  await drawer.getByRole("tab", { name: "This operator" }).click();
  await expect(drawer.getByTestId("guide-plugin-fallback")).toContainText("not loaded");
  await expect(drawer.getByTestId("guide-plugin-fallback")).toContainText("removed_plugin_x");
  await drawer.getByRole("tab", { name: "Placeholders & Rules" }).click();
  await expect(drawer).toContainText("Placeholder syntax");
  await expect(drawer).toContainText("Trigger rules comparison");

  // Published version view is read-only: fields are inert but ? Guide and Copy still work.
  const publishedDefinition = {
    nodes: [
      node("start", "start", {}, { x: 20, y: 20 }),
      node("n_bash", "bash", { command: "echo published" }, { x: 180, y: 20 }),
    ],
    edges: [{ source: "start", target: "n_bash" }],
    variables: [],
  };
  const readOnlyDagId = await createDraftTask(
    page,
    `E2E guide readonly ${Date.now()}`,
    publishedDefinition,
  );
  const published = await page.request.post(`/api/dags/${readOnlyDagId}/versions`, {
    data: { definition: publishedDefinition },
  });
  expect(published.status(), await published.text()).toBe(201);

  await page.goto(`/tasks/${readOnlyDagId}/design`);
  await page.getByLabel("Version").click();
  await page.getByRole("option", { name: /v1/ }).click();
  await expect(page.getByText(/v1 is read-only/)).toBeVisible();
  await page.getByTestId("operator-node-n_bash").click();
  await expect(page.locator("#design-inspector [inert]").first()).toBeAttached();
  await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(0);
  await expect(guideButton).toBeEnabled();
  await guideButton.click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "This operator" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const readOnlyCopy = drawer.getByTestId("guide-copy-button").first();
  await readOnlyCopy.click();
  await expect(readOnlyCopy).toContainText("Copied");
});

test("operator guide page supports search, category navigation, deep links, copy, theme, and mobile", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page);

  // Command palette shortcut.
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await palette.getByRole("option", { name: /Operator Guide/ }).click();
  await expect(page).toHaveURL(/\/operator-guide$/);
  await expect(page.getByRole("heading", { name: "Operator Guide", level: 1 })).toBeVisible();

  // Top-bar BookOpen entry is available from every signed-in page.
  await page.goto("/");
  const topGuideLink = page.getByRole("link", { name: "Operator Guide", exact: true });
  await expect(topGuideLink).toBeVisible();
  await topGuideLink.click();
  await expect(page).toHaveURL(/\/operator-guide$/);

  const search = page.getByLabel("Search operator guide");
  const results = page.getByTestId("guide-search-results");

  await search.fill("XCOM");
  await expect(results).toBeVisible();
  await expect(page.getByTestId("guide-search-section-advanced")).toBeVisible();
  await expect(page.getByTestId("guide-search-operator-sql_execute")).toBeVisible();
  await expect(page.getByTestId("guide-search-operator-bash")).toBeVisible();
  await expect(page.getByTestId("guide-search-operator-bash")).toContainText(/xcom/i);

  await search.fill("soft_fail");
  for (const id of [
    "timedelta",
    "http_sensor",
    "sftp_sensor",
    "sql_sensor",
    "external_task_sensor",
    "python_sensor",
  ]) {
    await expect(page.getByTestId(`guide-search-operator-${id}`)).toBeVisible();
  }
  await expect(page.getByTestId("guide-search-section-trigger-rules")).toBeVisible();

  await page.goto("/operator-guide?operator=http_sensor");
  const httpSensorDetail = page.getByTestId("guide-operator-detail");
  await expect(httpSensorDetail).toContainText("HTTP Sensor");
  await expect(httpSensorDetail).toContainText("request_timeout_seconds");
  await expect(httpSensorDetail).toContainText("json_path_equals");
  await page.goto("/operator-guide");

  await search.fill("file_import");
  await expect(page.getByTestId("guide-search-operator-file_import")).toBeVisible();
  await page.getByTestId("guide-search-operator-file_import").click();
  await expect(page).toHaveURL(/\/operator-guide\?operator=file_import$/);
  const fileImportDetail = page.getByTestId("guide-operator-detail");
  await expect(
    fileImportDetail.getByRole("heading", { name: "File Import", level: 2 }),
  ).toBeVisible();
  await expect(fileImportDetail).toContainText("rows_imported");
  await expect(fileImportDetail).toContainText("max_rows");
  await page.goto("/operator-guide");

  await search.fill("file_compress");
  await expect(page.getByTestId("guide-search-operator-file_compress")).toBeVisible();
  await page.getByTestId("guide-search-operator-file_compress").click();
  await expect(page).toHaveURL(/\/operator-guide\?operator=file_compress$/);
  const fileCompressDetail = page.getByTestId("guide-operator-detail");
  await expect(
    fileCompressDetail.getByRole("heading", { name: "File Compress", level: 2 }),
  ).toBeVisible();
  await expect(fileCompressDetail).toContainText("Zip Slip");
  await expect(fileCompressDetail).toContainText("500 MiB");
  await expect(fileCompressDetail).not.toContainText("OPERATOR_MAX_ARCHIVE_BYTES");
  await page.goto("/operator-guide");

  await search.fill("autocommit");
  await expect(page.getByTestId("guide-search-operator-sql_execute")).toBeVisible();
  await page.getByTestId("guide-search-operator-sql_execute").click();
  await expect(page).toHaveURL(/\/operator-guide\?operator=sql_execute$/);
  const detail = page.getByTestId("guide-operator-detail");
  await expect(detail.getByRole("heading", { name: "SQL Execute", level: 2 })).toBeVisible();
  await expect(detail).toContainText("autocommit");
  await expect(detail).toContainText("allow_multi_statement");
  await expect(detail).toContainText("mutually exclusive");
  await expect(search).toHaveValue("");

  await search.fill("keep_working_directory");
  await expect(page.getByTestId("guide-search-operator-python")).toBeVisible();
  await page.getByRole("navigation", { name: "Global guide sections" }).getByRole("button", { name: "Advanced settings" }).click();
  await expect(page).toHaveURL(/\/operator-guide#advanced$/);
  const advancedSection = page.getByTestId("guide-section-advanced");
  await expect(advancedSection).toBeVisible();
  await expect(advancedSection).toContainText("24 hours");
  await expect(advancedSection).toContainText("Keep working directory");
  await expect(advancedSection).not.toContainText("OPERATOR_TIMEOUT_MAX_SECONDS");
  await expect(advancedSection).not.toContainText("first_started_at");

  // Deep links to operators and global sections.
  await page.goto("/operator-guide?operator=sql_execute");
  const sqlDetail = page.getByTestId("guide-operator-detail");
  await expect(sqlDetail).toContainText("SQL Execute");
  const pageOrder = await sqlDetail.evaluate((el) => {
    const ex = el.querySelector('[data-testid="guide-quick-examples"]');
    const params = el.querySelector('[data-testid="guide-parameters-section"]');
    const notes = el.querySelector<HTMLDetailsElement>('[data-testid="guide-notes-limits"]');
    return {
      exampleBeforeParams: Boolean(
        ex && params && ex.compareDocumentPosition(params) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
      notesCollapsed: Boolean(notes && !notes.open),
    };
  });
  expect(pageOrder.exampleBeforeParams).toBe(true);
  expect(pageOrder.notesCollapsed).toBe(true);
  await sqlDetail.getByTestId("guide-notes-limits").locator("summary").click();
  await expect(sqlDetail.getByTestId("guide-notes-limits")).toHaveAttribute("open", "");
  const pageCopy = sqlDetail.getByTestId("guide-copy-button").first();
  await pageCopy.click();
  await expect(pageCopy).toContainText("Copied");
  const xcomCopy = sqlDetail.getByTestId("guide-xcom-copy-scalar");
  await xcomCopy.click();
  await expect(xcomCopy).toContainText("Copied");

  await page.goto("/operator-guide#trigger-rules");
  const triggerSection = page.getByTestId("guide-section-trigger-rules");
  const placeholdersSection = page.getByTestId("guide-section-placeholders");
  await expect(triggerSection).toBeVisible();
  await expect(
    triggerSection.getByRole("heading", { name: "Trigger rules", level: 2 }),
  ).toBeVisible();
  await expect(triggerSection).toContainText("Trigger rules comparison");
  await expect(triggerSection).toContainText("When to use");
  await expect(triggerSection).toContainText("none_failed_min_one_success");
  await expect(triggerSection).toContainText("all_done");
  await expect(triggerSection).toContainText("Soft fail");
  await expect(triggerSection).not.toContainText("Placeholder syntax");
  await expect(triggerSection).not.toContainText("Where placeholders expand");
  await expect(page.locator("#placeholders")).toBeAttached();
  await expect(placeholdersSection).toBeVisible();
  await expect(placeholdersSection).toContainText("Placeholder syntax");
  await expect(placeholdersSection).toContainText("Where placeholders expand");
  await expect(placeholdersSection).not.toContainText("Trigger rules comparison");
  await expect(page.getByText("Placeholder syntax", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Trigger rules comparison", { exact: true })).toHaveCount(1);

  // Sidebar navigation to Trigger rules renders its own content without duplicating placeholders.
  await page.goto("/operator-guide");
  await page
    .getByRole("navigation", { name: "Global guide sections" })
    .getByRole("button", { name: "Trigger rules" })
    .click();
  await expect(page).toHaveURL(/\/operator-guide#trigger-rules$/);
  await expect(triggerSection).toBeVisible();
  await expect(triggerSection).toContainText("Trigger rules comparison");
  await expect(triggerSection).toContainText("When to use");
  await expect(triggerSection).not.toContainText("Placeholder syntax");
  await expect(page.getByText("Placeholder syntax", { exact: true })).toHaveCount(1);

  // Category sidebar navigation.
  await page.goto("/operator-guide");
  const directory = page.locator("#operator-guide-directory");
  await directory.getByRole("button", { name: /^SQL Execute/ }).click();
  await expect(page.getByTestId("guide-operator-detail")).toContainText("SQL Execute");
  await expect(page).toHaveURL(/\/operator-guide\?operator=sql_execute$/);

  // Dark and light themes keep the guide readable.
  await page.goto("/operator-guide?operator=sql_execute");
  await page.getByRole("button", { name: "Dark theme", exact: true }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  const codeBlock = page.getByTestId("guide-operator-detail").locator("pre").first();
  await expect(codeBlock).toBeVisible();
  await expect(codeBlock).toHaveClass(/bg-zinc-950/);
  await page.getByRole("button", { name: "Light theme", exact: true }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(codeBlock).toBeVisible();

  // Removed plugin deep link degrades cleanly.
  await page.goto("/operator-guide?operator=removed_plugin_x");
  await expect(page.getByTestId("guide-plugin-fallback")).toContainText("not loaded");
  await expect(page.getByTestId("guide-operator-detail")).toContainText("Plugin unavailable");
  await expect(page.getByTestId("guide-section-advanced")).toBeVisible();

  // Mobile: categories collapse, open on demand, and the page never scrolls sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/operator-guide");
  await expect(page.getByRole("heading", { name: "Operator Guide", level: 1 })).toBeVisible();
  const browse = page.getByRole("button", { name: "Browse categories" });
  await expect(browse).toBeVisible();
  await expect(directory).toBeHidden();
  await browse.click();
  await expect(directory).toBeVisible();
  await directory.getByRole("button", { name: /^SQL Export/ }).click();
  await expect(page.getByTestId("guide-operator-detail")).toContainText("SQL Export");
  const overflowAfterSelection = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    viewportWidth: window.innerWidth,
  }));
  expect(overflowAfterSelection.documentWidth).toBeLessThanOrEqual(
    overflowAfterSelection.viewportWidth + 1,
  );
  expect(overflowAfterSelection.bodyWidth).toBeLessThanOrEqual(
    overflowAfterSelection.viewportWidth + 1,
  );
  const overflow = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
    viewportWidth: window.innerWidth,
  }));
  expect(overflow.documentWidth).toBeLessThanOrEqual(overflow.viewportWidth + 1);
  expect(overflow.bodyWidth).toBeLessThanOrEqual(overflow.viewportWidth + 1);

  // AC-5: a 300-character unknown operator deep link never overflows horizontally at 390px.
  const longOperator = `missing_${"x".repeat(292)}`;
  expect(longOperator).toHaveLength(300);
  await page.setViewportSize({ width: 390, height: 812 });
  await page.goto(`/operator-guide?operator=${longOperator}`);
  const longFallback = page.getByTestId("guide-plugin-fallback");
  await expect(longFallback).toContainText(longOperator);
  const longOverflow = await page.evaluate(() => ({
    documentScrollWidth: document.documentElement.scrollWidth,
    documentClientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    bodyClientWidth: document.body.clientWidth,
  }));
  expect(longOverflow.documentScrollWidth).toBeLessThanOrEqual(longOverflow.documentClientWidth);
  expect(longOverflow.bodyScrollWidth).toBeLessThanOrEqual(longOverflow.bodyClientWidth);
  const fallbackOverflow = await longFallback.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(fallbackOverflow.scrollWidth).toBeLessThanOrEqual(fallbackOverflow.clientWidth);

  // AC-7: search indexes loaded custom plugins and opens their guide details.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/operator-guide");
  const pluginSearch = page.getByLabel("Search operator guide");
  await pluginSearch.fill("example_echo");
  const pluginHit = page.getByTestId("guide-search-operator-example_echo");
  await expect(pluginHit).toBeVisible({ timeout: 20_000 });
  await expect(pluginHit).toContainText("Example Echo");
  await expect(pluginHit).toContainText("Custom plugin");
  await expect(page.getByTestId("guide-search-operator-example_echo")).toHaveCount(1);
  await pluginHit.click();
  await expect(page).toHaveURL(/\/operator-guide\?operator=example_echo$/);
  const pluginDetail = page.getByTestId("guide-operator-detail");
  await expect(pluginDetail).toContainText("Example Echo");
  await expect(pluginDetail).toContainText("Custom plugin");
  await expect(pluginDetail).toContainText("message");

  // Start node reflects Run Inputs & Task Variables (no stale "Inputs drawer").
  await page.goto("/operator-guide?operator=start");
  const startDetail = page.getByTestId("guide-operator-detail");
  await expect(startDetail).toContainText("Run Inputs");
  await expect(startDetail).toContainText("Task Variables");
  await expect(startDetail).not.toContainText("Inputs drawer");

  // AC-6: the Python guide documents the non-overridable context variable.
  await page.goto("/operator-guide?operator=python");
  await page.getByTestId("guide-operator-detail").getByTestId("guide-notes-limits").locator("summary").click();
  await expect(page.getByTestId("guide-operator-detail")).toContainText(
    "TASKOPS_CONTEXT_JSON is always injected after node env and cannot be overridden",
  );

  expect(errors).toEqual([]);
});

test("operator guide drawer traps focus, wires ARIA tabs, supports arrow keys, and restores focus", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const dagId = await createDraftTask(page, `E2E guide focus ${Date.now()}`, guideDefinition());
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);
  await page.getByTestId("operator-node-n_bash").click();
  const guideButton = page.getByRole("button", { name: "? Guide", exact: true });
  await expect(guideButton).toBeEnabled();
  await guideButton.click();
  const drawer = page.getByTestId("operator-guide-drawer");
  await expect(drawer).toBeVisible();

  const tabs = drawer.getByRole("tab");
  await expect(tabs).toHaveCount(3);
  const tabOperator = drawer.getByRole("tab", { name: "This operator" });
  const tabAdvanced = drawer.getByRole("tab", { name: "Advanced" });
  const tabPlaceholders = drawer.getByRole("tab", { name: "Placeholders & Rules" });

  // Focus moves into the drawer when it opens.
  await expect(tabOperator).toBeFocused();
  const focusInsideDrawer = () =>
    page.evaluate(() => {
      const drawerElement = document.querySelector('[data-testid="operator-guide-drawer"]');
      return Boolean(
        drawerElement && document.activeElement && drawerElement.contains(document.activeElement),
      );
    });
  expect(await focusInsideDrawer()).toBe(true);

  const assertTabAria = async (active: Locator) => {
    const activeId = await active.getAttribute("id");
    const activeControls = await active.getAttribute("aria-controls");
    expect(activeId, "active tab id").toBeTruthy();
    expect(activeControls, "active tab aria-controls").toBeTruthy();
    for (const tab of [tabOperator, tabAdvanced, tabPlaceholders]) {
      const id = await tab.getAttribute("id");
      expect(id, "tab id").toBeTruthy();
      const selected = (await tab.getAttribute("aria-selected")) === "true";
      const controls = await tab.getAttribute("aria-controls");
      if (selected) {
        expect(controls, "active tab aria-controls").toBe(activeControls);
      } else {
        expect(controls, "inactive tab aria-controls").toBeNull();
      }
      await expect(tab).toHaveAttribute("tabindex", selected ? "0" : "-1");
    }
    const panels = drawer.getByRole("tabpanel");
    await expect(panels).toHaveCount(1);
    await expect(panels).toHaveAttribute("id", activeControls!);
    await expect(panels).toHaveAttribute("aria-labelledby", activeId!);
    const dangling = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="tab"][aria-controls]'))
        .map((tab) => {
          const id = tab.getAttribute("aria-controls");
          const target = id ? document.getElementById(id) : null;
          return {
            id,
            ok: Boolean(target && target.getAttribute("role") === "tabpanel"),
          };
        })
        .filter((entry) => !entry.ok),
    );
    expect(dangling).toEqual([]);
  };
  await assertTabAria(tabOperator);

  // Arrow keys, Home, and End switch tabs and move focus with them.
  await tabOperator.focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabAdvanced).toHaveAttribute("aria-selected", "true");
  await expect(tabAdvanced).toBeFocused();
  await expect(drawer.getByTestId("guide-operator-advanced-notes")).toBeVisible();
  await assertTabAria(tabAdvanced);

  await page.keyboard.press("End");
  await expect(tabPlaceholders).toHaveAttribute("aria-selected", "true");
  await expect(tabPlaceholders).toBeFocused();
  await assertTabAria(tabPlaceholders);

  await page.keyboard.press("ArrowRight");
  await expect(tabOperator).toHaveAttribute("aria-selected", "true");
  await expect(tabOperator).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tabPlaceholders).toHaveAttribute("aria-selected", "true");
  await expect(tabPlaceholders).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tabOperator).toHaveAttribute("aria-selected", "true");
  await expect(tabOperator).toBeFocused();
  await assertTabAria(tabOperator);

  // Tab and Shift+Tab trap focus inside the drawer and cycle through every control.
  const focusableCount = await drawer.evaluate((element) => {
    const selector =
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(element.querySelectorAll<HTMLElement>(selector)).filter(
      (node) =>
        node.tabIndex >= 0 &&
        node.getAttribute("aria-hidden") !== "true" &&
        (node.offsetWidth > 0 || node.offsetHeight > 0 || node.getClientRects().length > 0),
    ).length;
  });
  expect(focusableCount).toBeGreaterThan(2);
  for (let index = 0; index < focusableCount + 2; index += 1) {
    await page.keyboard.press("Tab");
    expect(await focusInsideDrawer(), `Tab ${index + 1} should stay inside the drawer`).toBe(true);
  }
  for (let index = 0; index < focusableCount + 2; index += 1) {
    await page.keyboard.press("Shift+Tab");
    expect(await focusInsideDrawer(), `Shift+Tab ${index + 1} should stay inside the drawer`).toBe(
      true,
    );
  }

  // Escape closes the drawer and restores focus to the original trigger.
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(guideButton).toBeFocused();

  // The close button also restores focus to the trigger.
  await guideButton.click();
  await expect(drawer).toBeVisible();
  await drawer.getByRole("button", { name: "Close operator guide" }).click();
  await expect(drawer).toBeHidden();
  await expect(guideButton).toBeFocused();

  // The drawer has no full-screen backdrop: clicking a canvas node still switches nodes.
  await guideButton.click();
  await expect(drawer).toBeVisible();
  await page.getByTestId("operator-node-n_sql").click();
  await expect(drawer.getByRole("heading", { name: "SQL Execute", level: 2 })).toBeVisible();

  // AC-1: the old node's guide button unmounts on node switch, so Escape must
  // return focus to the current node's guide button instead of dropping it.
  const inspectorGuideButton = page.locator(
    '#design-inspector [data-testid="inspector-guide-button"]',
  );
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(inspectorGuideButton).toBeFocused();

  // The close button takes the same fallback after switching to another node.
  await inspectorGuideButton.click();
  await expect(drawer).toBeVisible();
  await page.getByTestId("operator-node-n_sensor").click();
  await expect(drawer.getByRole("heading", { name: "SFTP Sensor", level: 2 })).toBeVisible();
  await drawer.getByRole("button", { name: "Close operator guide" }).click();
  await expect(drawer).toBeHidden();
  await expect(inspectorGuideButton).toBeFocused();
});

test("guide drawer returns focus to the canvas after clearing the selected node", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const dagId = await createDraftTask(
    page,
    `E2E guide canvas focus ${Date.now()}`,
    guideDefinition(),
  );
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);

  const drawer = page.getByTestId("operator-guide-drawer");
  const guideButton = page.getByRole("button", { name: "? Guide", exact: true });
  await page.getByTestId("operator-node-n_bash").click();
  await expect(guideButton).toBeEnabled();
  await guideButton.click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("heading", { name: "Bash", level: 2 })).toBeVisible();

  // Clicking a blank spot on the pane clears the node selection while the
  // drawer stays open, so the original trigger and the inspector guide button
  // both unmount before Escape closes the drawer.
  const blankPoint = await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>(".react-flow__pane");
    if (!pane) return null;
    const rect = pane.getBoundingClientRect();
    const drawerEl = document.querySelector<HTMLElement>('[data-testid="operator-guide-drawer"]');
    const drawerLeft = drawerEl ? drawerEl.getBoundingClientRect().left : rect.right;
    const right = Math.min(rect.right, drawerLeft) - 16;
    for (let y = rect.top + 16; y < rect.bottom - 16; y += 20) {
      for (let x = rect.left + 16; x < right; x += 20) {
        const target = document.elementFromPoint(x, y);
        if (
          !target ||
          target.closest(".react-flow__node, .react-flow__edge, .react-flow__panel, .canvas-toolbar-dock") ||
          target.closest(".react-flow__pane") !== pane
        ) {
          continue;
        }
        return { x, y };
      }
    }
    return null;
  });
  expect(blankPoint).not.toBeNull();
  await page.mouse.click(blankPoint!.x, blankPoint!.y);

  await expect(drawer.getByRole("heading", { name: "Select a node", level: 2 })).toBeVisible();
  await expect(
    page.locator('#design-inspector [data-testid="inspector-guide-button"]'),
  ).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  const canvas = page.getByTestId("design-canvas");
  await expect(canvas).toBeFocused();
  await expect(page.locator("body")).not.toBeFocused();
  expect(
    await page.evaluate(() => {
      const active = document.activeElement;
      const canvasEl = document.querySelector('[data-testid="design-canvas"]');
      return Boolean(active && canvasEl && canvasEl.contains(active));
    }),
  ).toBe(true);
});
