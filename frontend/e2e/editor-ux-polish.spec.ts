import { expect, test, type Locator, type Page } from "@playwright/test";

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

async function dragBetween(page: Page, from: Locator, to: Locator) {
  await page.waitForTimeout(300);
  const source = await from.boundingBox();
  const target = await to.boundingBox();
  expect(source, "drag source should be visible").not.toBeNull();
  expect(target, "drop target should be visible").not.toBeNull();
  if (!source || !target) return;
  const startX = source.x + source.width / 2;
  const startY = source.y + source.height / 2;
  await page.mouse.move(startX, startY);
  await page.waitForTimeout(150);
  await page.mouse.down();
  await page.waitForTimeout(150);
  await page.mouse.move(startX + 16, startY + 4, { steps: 4 });
  await page.waitForTimeout(80);
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {
    steps: 20,
  });
  await page.waitForTimeout(200);
  await page.mouse.up();
}

test("sql_branch boolean ports create labeled true and false edges and publish cleanly", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E sql branch labels ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = {
    nodes: [
      node("n1", "start", {}, { x: 40, y: 180 }),
      node(
        "n2",
        "sql_branch",
        { data_source: "warehouse", sql: "SELECT true" },
        { x: 360, y: 160 },
      ),
      node("n3", "empty", {}, { x: 760, y: 80 }, { display_name: "Left" }),
    ],
    edges: [{ source: "n1", target: "n2" }],
    variables: [],
  };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  await page.getByTestId("operator-node-n2").click();
  await expect(page.getByTestId("sql-branch-boolean-hint")).toHaveText(
    "Drag one connection from the green true port and one from the red false port on the node. Only the matched branch runs; the other is skipped.",
  );

  // Drag the true port onto the existing Left node.
  await dragBetween(
    page,
    page.locator('.react-flow__node[data-id="n2"] .react-flow__handle.source.is-true'),
    page.locator('.react-flow__node[data-id="n3"] .react-flow__handle.target'),
  );
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
  await expect(page.locator(".operator-edge__label.is-branch-true")).toHaveText("true");

  // Drag the false port to empty canvas space and quick-add a connected Empty node.
  const falseHandle = await page
    .locator('.react-flow__node[data-id="n2"] .react-flow__handle.source.is-false')
    .boundingBox();
  const canvas = await page.locator(".react-flow__pane").boundingBox();
  expect(falseHandle).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (!falseHandle || !canvas) return;
  await page.mouse.move(
    falseHandle.x + falseHandle.width / 2,
    falseHandle.y + falseHandle.height / 2,
  );
  await page.waitForTimeout(120);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width * 0.8, canvas.y + canvas.height * 0.78, {
    steps: 16,
  });
  await page.waitForTimeout(120);
  await page.mouse.up();
  const menu = page.getByRole("menu", { name: "Quick add operator" });
  await expect(menu).toBeVisible();
  await menu.getByTestId("quick-add-search").fill("empty");
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await expect(page.locator(".react-flow__edge")).toHaveCount(3);
  await expect(page.locator(".operator-edge__label.is-branch-false")).toHaveText("false");

  await page.getByRole("button", { name: "Publish version" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Publish v\d+$/ }).click();
  await expect(page.getByText("Published v1", { exact: true }).first()).toBeVisible();

  const versions = (await (
    await page.request.get(`/api/dags/${dagId}/versions`)
  ).json()) as Array<{ definition: { edges: Array<Record<string, unknown>> } }>;
  const savedEdges = versions[0].definition.edges;
  expect(savedEdges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "n2", target: "n3", label: "true" }),
      expect.objectContaining({ source: "n2", label: "false" }),
    ]),
  );
  const falseEdge = savedEdges.find((edge) => edge.source === "n2" && edge.label === "false");
  expect(typeof falseEdge?.target).toBe("string");
  expect(falseEdge?.target).not.toBe("n3");
});

test("sql_execute XCom quick enable and branch upstream ordering hints", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E editor polish ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = {
    nodes: [
      node("n1", "start", {}, { x: 40, y: 60 }, { display_name: "Start" }),
      node(
        "n2",
        "bash",
        { command: "echo on" },
        { x: 240, y: 60 },
        { display_name: "Upstream on", pass_output_to_downstream: true },
      ),
      node(
        "n3",
        "bash",
        { command: "echo off" },
        { x: 440, y: 60 },
        { display_name: "Upstream off", pass_output_to_downstream: false },
      ),
      node(
        "n4",
        "bash",
        { command: "echo side" },
        { x: 240, y: 200 },
        { display_name: "Side", pass_output_to_downstream: false },
      ),
      node(
        "n5",
        "branch",
        {
          left_node: "n4",
          left_field: "ok",
          op: "==",
          right_kind: "bool",
          right: true,
        },
        { x: 680, y: 120 },
        { display_name: "Route" },
      ),
      node(
        "n6",
        "sql_execute",
        { data_source: "warehouse", sql: "SELECT 1" },
        { x: 680, y: 320 },
        { display_name: "Run query" },
      ),
    ],
    edges: [
      { source: "n1", target: "n2" },
      { source: "n2", target: "n3" },
      { source: "n3", target: "n5" },
      { source: "n1", target: "n6" },
    ],
    variables: [],
  };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);

  // Branch: a legacy non-upstream saved value stays visible with both hints.
  await page.getByTestId("operator-node-n5").click();
  const leftField = page.locator('#design-inspector [data-field="left_node"]');
  await expect(leftField.getByRole("combobox")).toHaveValue(
    "Side (Bash) (not connected upstream)",
  );
  await expect(page.getByTestId("branch-not-upstream-hint")).toHaveText(
    "Connect this node upstream of the branch so its output is ready before the condition runs.",
  );
  await expect(page.getByTestId("branch-no-xcom-hint")).toHaveText(
    "This node does not share output yet. Turn on 'Share output (XCom)' on that node so this branch can read its value.",
  );

  await leftField.getByRole("combobox").click();
  const options = page.getByRole("option");
  await expect(options).toHaveCount(5);
  await expect
    .poll(async () => options.allTextContents())
    .toEqual([
      "Start (Start)",
      "Upstream on (Bash)",
      "Upstream off (Bash)",
      "Side (Bash) (not connected upstream)",
      "Run query (SQL Execute) (not connected upstream)",
    ]);
  await page.getByRole("option", { name: "Upstream off (Bash)", exact: true }).click();
  await expect(leftField.getByRole("combobox")).toHaveValue("Upstream off (Bash)");
  await expect(page.getByTestId("branch-not-upstream-hint")).toHaveCount(0);
  await expect(page.getByTestId("branch-no-xcom-hint")).toBeVisible();

  await leftField.getByRole("combobox").click();
  await page.getByRole("option", { name: "Start (Start)", exact: true }).click();
  await expect(leftField.getByRole("combobox")).toHaveValue("Start (Start)");
  await expect(page.getByTestId("branch-not-upstream-hint")).toHaveCount(0);
  await expect(page.getByTestId("branch-no-xcom-hint")).toHaveCount(0);

  await leftField.getByRole("combobox").click();
  await page.getByRole("option", { name: "Upstream on (Bash)", exact: true }).click();
  await expect(leftField.getByRole("combobox")).toHaveValue("Upstream on (Bash)");
  await expect(page.getByTestId("branch-no-xcom-hint")).toHaveCount(0);

  // SQL Execute: switching Publish result automatically syncs Share output (XCom).
  await page.getByTestId("operator-node-n6").click();
  const fetchField = page.locator('#design-inspector [data-field="fetch_mode"]');
  await chooseSelect(fetchField.getByRole("combobox"), "Scalar (first row, first column)");
  await expect(page.getByTestId("sql-execute-xcom-hint")).toHaveCount(0);
  await expect(page.getByTestId("sql-execute-xcom-confirmed")).toHaveText(
    "Result will be shared with downstream nodes via XCom.",
  );
  await page.getByRole("tab", { name: "Advanced" }).click();
  await expect(
    page.getByRole("switch", { name: "Share output with downstream nodes (XCom)" }),
  ).toHaveAttribute("aria-checked", "true");

  // Switching back to Do not publish automatically turns Share output (XCom) off.
  await page.getByRole("tab", { name: "Config" }).click();
  await chooseSelect(fetchField.getByRole("combobox"), "Do not publish");
  await expect(page.getByTestId("sql-execute-xcom-confirmed")).toHaveCount(0);
  await page.getByRole("tab", { name: "Advanced" }).click();
  await expect(
    page.getByRole("switch", { name: "Share output with downstream nodes (XCom)" }),
  ).toHaveAttribute("aria-checked", "false");
});

test("external task sensor uses unified pickers, keeps saved ids, and falls back to manual input", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = Date.now();
  const targetName = `E2E sensor target ${suffix}`;
  const targetCreated = await page.request.post("/api/dags", {
    data: { name: targetName, concurrency: 1 },
  });
  expect(targetCreated.status()).toBe(201);
  const target = (await targetCreated.json()) as { id: number };
  const startNode = node("start", "start", {}, { x: 40, y: 120 }, { display_name: "Start" });
  const extractNode = node(
    "extract",
    "bash",
    { command: "echo extract" },
    { x: 300, y: 120 },
    { display_name: "Extract" },
  );
  const legacyNode = node(
    "legacy_node",
    "bash",
    { command: "echo legacy" },
    { x: 300, y: 240 },
    { display_name: "Legacy" },
  );
  const firstVersion = await page.request.post(`/api/dags/${target.id}/versions`, {
    data: {
      definition: {
        nodes: [startNode, extractNode, legacyNode],
        edges: [
          { source: "start", target: "extract" },
          { source: "start", target: "legacy_node" },
        ],
        variables: [],
      },
    },
  });
  expect(firstVersion.status()).toBe(201);

  const sourceCreated = await page.request.post("/api/dags", {
    data: { name: `E2E sensor editor ${suffix}`, concurrency: 1 },
  });
  expect(sourceCreated.status()).toBe(201);
  const dagId = (await sourceCreated.json()).id as number;
  const definition = {
    nodes: [
      node("n1", "start", {}, { x: 40, y: 140 }),
      node(
        "n2",
        "external_task_sensor",
        {
          external_dag_id: String(target.id),
          external_node_id: "legacy_node",
          match_mode: "aligned_schedule",
          allowed_states: ["success"],
          failed_states: ["failed", "cancelled"],
          poke_interval_seconds: 30,
          soft_fail: false,
        },
        { x: 320, y: 120 },
        { display_name: "Wait upstream" },
      ),
    ],
    edges: [{ source: "n1", target: "n2" }],
    variables: [],
  };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);

  // A newer target version drops legacy_node, so the saved draft now points at
  // a node id that is no longer in the target task's latest version.
  const secondVersion = await page.request.post(`/api/dags/${target.id}/versions`, {
    data: {
      definition: {
        nodes: [startNode, extractNode],
        edges: [{ source: "start", target: "extract" }],
        variables: [],
      },
    },
  });
  expect(secondVersion.status()).toBe(201);

  await page.goto(`/tasks/${dagId}/design`);
  await page.getByTestId("operator-node-n2").click();
  const inspector = page.locator("#design-inspector");
  await expect(inspector.getByText("Or task id", { exact: true })).toHaveCount(0);
  const taskField = inspector.locator('[data-field="external_dag_id"]');
  await expect(taskField.locator("input")).toHaveCount(1);
  const nodeField = inspector.locator('[data-field="external_node_id"]');
  await expect(page.locator("#design-inspector datalist")).toHaveCount(0);
  const taskInput = taskField.locator('input[role="combobox"]');
  await expect(taskInput).toHaveValue(`${target.id} ${targetName}`);

  // Saved node id outside the latest version is kept and annotated.
  await expect(nodeField.locator('input[role="combobox"]')).toHaveValue(
    "legacy_node (not in latest version)",
  );
  await expect(page.getByTestId("external-node-stale-hint")).toHaveText(
    "Node legacy_node is not in the target task's latest version. The saved id is kept.",
  );
  await nodeField.locator('input[role="combobox"]').click();
  await expect
    .poll(async () => page.getByRole("option").allTextContents())
    .toEqual([
      "Whole task run",
      "Start (start)",
      "Extract (bash)",
      "legacy_node (not in latest version)",
    ]);
  await page.getByRole("option", { name: "Extract (bash)", exact: true }).click();
  await expect(nodeField.locator('input[role="combobox"]')).toHaveValue("Extract (bash)");
  await nodeField.locator('button[aria-label="Clear selection"]').click();
  await expect(nodeField.locator('input[role="combobox"]')).toHaveValue("Whole task run");

  await nodeField.locator('input[role="combobox"]').click();
  await page.getByRole("option", { name: "Extract (bash)", exact: true }).click();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();
  const saved = (await (await page.request.get(`/api/dags/${dagId}/draft`)).json()) as {
    definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> };
  };
  const savedConfig = saved.definition.nodes.find((item) => item.id === "n2")?.config;
  expect(savedConfig).toMatchObject({
    external_dag_id: String(target.id),
    external_node_id: "extract",
  });

  // Typing a numeric id that is not in the task list applies it directly, and
  // the failed target lookup keeps the saved node id with a manual fallback.
  await taskInput.click();
  await taskInput.fill("999999");
  await expect(page.getByRole("option", { name: "Use task ID 999999" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(taskInput).toHaveValue("Task 999999");
  await taskField.getByTestId("field-help-trigger").click();
  await expect(page.getByRole("tooltip")).toContainText(
    "Task 999999 is not in the loaded list. Its numeric ID is used as entered.",
  );
  await page.keyboard.press("Escape");
  const manual = page.getByTestId("external-node-id-manual");
  await expect(manual).toBeVisible();
  await nodeField.getByTestId("field-help-trigger").click();
  await expect(page.getByRole("tooltip")).toContainText("Target nodes could not be loaded.");
  await page.keyboard.press("Escape");
  await expect(manual).toHaveValue("extract");

  // When the task list itself fails to load, a numeric id can still be applied.
  await page.route("**/api/dags", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ detail: "simulated list failure" }),
      });
      return;
    }
    await route.continue();
  });
  await page.reload();
  await page.getByTestId("operator-node-n2").click();
  const failedTaskField = page.locator('#design-inspector [data-field="external_dag_id"]');
  const failedTaskInput = failedTaskField.locator('input[role="combobox"]');
  await failedTaskField.getByTestId("field-help-trigger").click();
  await expect(page.getByRole("tooltip")).toContainText(
    "Tasks could not be loaded. Type a numeric task ID and press Enter to use it.",
  );
  await page.keyboard.press("Escape");
  await failedTaskField.locator('button[aria-label="Clear selection"]').click();
  await failedTaskInput.fill(String(target.id));
  await expect(
    page.getByRole("option", { name: `Use task ID ${target.id}` }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(failedTaskInput).toHaveValue(`Task ${target.id}`);
  const reloadedNodeField = page.locator('#design-inspector [data-field="external_node_id"]');
  await expect(reloadedNodeField.locator('input[role="combobox"]')).toHaveValue(
    "Extract (bash)",
  );
});

test("wait and sensor soft fail hints avoid internal keys; dirty selectors explain disabled options", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E copy and dirty reasons ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = {
    nodes: [
      node("n1", "start", {}, { x: 40, y: 40 }),
      node("n2", "bash", { command: "echo hi" }, { x: 240, y: 40 }, { display_name: "Bash" }),
      node("n3", "python", { mode: "inline", code: "print(1)" }, { x: 460, y: 40 }, {
        display_name: "Python",
      }),
      node("n4", "timedelta", { seconds: 5 }, { x: 40, y: 220 }, { display_name: "Wait" }),
      node(
        "n5",
        "sftp_sensor",
        { host: "h", remote_path: "/tmp", match_pattern: "*.csv", poke_interval_seconds: 30 },
        { x: 240, y: 220 },
        { display_name: "SFTP Sensor" },
      ),
      node(
        "n6",
        "sql_sensor",
        { data_source: "warehouse", sql: "SELECT 1", poke_interval_seconds: 30 },
        { x: 460, y: 220 },
        { display_name: "SQL Sensor" },
      ),
      node(
        "n7",
        "python_sensor",
        { code: "print(True)", poke_interval_seconds: 30 },
        { x: 680, y: 220 },
        { display_name: "Python Sensor" },
      ),
      node(
        "n8",
        "external_task_sensor",
        { external_dag_id: "1", poke_interval_seconds: 30 },
        { x: 900, y: 220 },
        { display_name: "External Sensor" },
      ),
    ],
    edges: [
      { source: "n1", target: "n2" },
      { source: "n1", target: "n3" },
    ],
    variables: [],
  };
  const published = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition },
  });
  expect(published.status()).toBe(201);
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(8);

  // Every Wait and Sensor inspector uses plain-language soft fail copy.
  for (const nodeId of ["n4", "n5", "n6", "n7", "n8"]) {
    await page.getByTestId(`operator-node-${nodeId}`).click();
    const field = page.locator('#design-inspector [data-field="soft_fail"]');
    await field.getByTestId("field-help-trigger").click();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toContainText(
      'Mark this attempt cancelled instead of failed when the node timeout (in Advanced) is reached, so downstream nodes using "At least one succeeded (none failed)" can continue.',
    );
    const text = await tooltip.textContent();
    expect(text).not.toContain("timeout_seconds");
    expect(text).not.toContain("none_failed_min_one_success");
    await page.keyboard.press("Escape");
  }

  // Clean draft shows no disabled reasons on published versions.
  await page.getByLabel("Version").click();
  await expect(page.getByRole("option", { name: /v1/ })).toBeEnabled();
  await page.keyboard.press("Escape");

  // Unsaved edits disable published versions and explain why.
  await page.getByTestId("operator-node-n2").click();
  const labelField = page
    .locator("#design-inspector .inspector-field")
    .filter({ hasText: "Node label" })
    .locator("input");
  await labelField.fill("Bash edited");
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.getByLabel("Version").click();
  const versionOption = page.getByRole("option", { name: /v1/ });
  await expect(versionOption).toBeDisabled();
  await expect(versionOption).toContainText("Save or publish draft to switch versions");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Run options" }).click();
  const runPublished = page.getByRole("menuitem", { name: /Run Published v1/ });
  await expect(runPublished).toBeVisible();
  await expect(runPublished).toContainText("Save or publish unsaved edits first");
  await expect(runPublished).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  // Python tool hints use plain language inside help tooltips while the example keeps the syntax.
  await page.getByTestId("operator-node-n3").click();
  const modeField = page.locator('#design-inspector [data-field="mode"]');
  await modeField.getByTestId("field-help-trigger").click();
  await expect(page.getByRole("tooltip")).toContainText("mounted script folder");
  await page.keyboard.press("Escape");
  await chooseSelect(modeField.getByRole("combobox"), "Script file");
  const argsField = page.locator('#design-inspector [data-field="args"]');
  await argsField.getByTestId("field-help-trigger").click();
  await expect(page.getByRole("tooltip")).toContainText(/upstream shared outputs/i);
  await page.keyboard.press("Escape");
  const visibleHints = await page
    .locator("#design-inspector .inspector-hint, #design-inspector .inspector-note p")
    .allTextContents();
  const hintText = visibleHints.join("\n");
  expect(hintText).not.toContain("PYTHON_SCRIPTS_DIR");
  expect(hintText).not.toContain("TASKOPS_XCOM_JSON");
  expect(hintText).not.toContain("TASKOPS_DOWNSTREAM_IDS");
  await expect(page.locator("#design-inspector pre")).toContainText("TASKOPS_XCOM_JSON");
});
