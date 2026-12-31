import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

const BUILDIN_OPERATORS = [
  "start",
  "bash",
  "python",
  "python_branch",
  "python_sensor",
  "ssh",
  "sql_execute",
  "sql_check",
  "sql_branch",
  "sql_export",
  "file_import",
  "timedelta",
  "branch",
  "short_circuit",
  "empty",
  "http",
  "http_sensor",
  "sftp",
  "sftp_sensor",
  "sql_sensor",
  "external_task_sensor",
  "send_email",
  "trigger_task",
] as const;

const OPERATOR_CONFIGS: Record<string, Record<string, unknown>> = {
  bash: { command: "echo hello" },
  python: { mode: "inline", code: "print('hello')" },
  python_branch: { mode: "inline", code: "print('BRANCH []')" },
  python_sensor: { code: "True", poke_interval_seconds: 30, soft_fail: false },
  ssh: { host: "", command: "echo hello" },
  sql_execute: { data_source: "", sql: "SELECT 1", fetch_mode: "scalar" },
  sql_check: { data_source: "", sql: "SELECT 1", check_mode: "truthy" },
  sql_branch: { data_source: "", sql: "SELECT 1", mode: "boolean" },
  sql_export: { data_source: "", format: "csv", sql: "SELECT 1", encoding: "utf-8-sig" },
  file_import: {
    data_source: "",
    source_path: "orders.csv",
    file_format: "auto",
    sheet_name: "Orders",
    delimiter: ",",
    encoding: "utf-8",
    target_table: "public.orders",
    write_mode: "append",
    batch_size: 1000,
    max_rows: 100000,
  },
  timedelta: { seconds: 1 },
  branch: { left_node: "", left_field: "", op: "==", right: "", right_kind: "string" },
  short_circuit: {
    mode: "template",
    template: "{{ var.enabled }}",
    comparator: "truthy",
  },
  http: {
    http_connection: "",
    method: "GET",
    path: "/health",
    headers: [],
    body_source: "text",
    body: "",
    expected_status: "2xx",
  },
  http_sensor: {
    http_connection: "",
    method: "GET",
    path: "/health",
    headers: {},
    body: "",
    expected_status: "200",
    response_check_mode: "status_only",
    json_path: "",
    expected_value: "",
    pattern: "",
    poke_interval_seconds: 30,
    request_timeout_seconds: 15,
  },
  sftp: { host: "", direction: "put", local_path: "", remote_path: "/incoming/a.csv" },
  sftp_sensor: { host: "", remote_path: "/incoming", match_pattern: "*.csv", poke_interval_seconds: 30 },
  sql_sensor: {
    data_source: "",
    sql: "SELECT 1",
    poke_interval_seconds: 30,
    success_condition: "truthy",
    fail_on_empty: false,
    soft_fail: false,
  },
  external_task_sensor: {
    external_dag_id: "",
    external_node_id: "",
    match_mode: "aligned_schedule",
    offset_seconds: 0,
    tolerance_seconds: 300,
    window_seconds: 86400,
    allowed_states: ["success"],
    failed_states: ["failed", "cancelled"],
    poke_interval_seconds: 30,
    soft_fail: false,
  },
  trigger_task: {
    target_dag_id: "",
    wait_for_completion: true,
    poke_interval_seconds: 15,
    on_conflict: "fail",
    propagate_failure: true,
  },
  send_email: {
    smtp_connection: "",
    to: "",
    cc: "",
    bcc: "",
    subject: "",
    body_html: "",
    attachments: "",
  },
};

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

async function createDraftTask(page: Page, name: string, definition: object): Promise<number> {
  const created = await json(
    await page.request.post("/api/dags", { data: { name, concurrency: 1 } }),
  );
  const dagId = created.id as number;
  await json(
    await page.request.put(`/api/dags/${dagId}/draft`, {
      data: { definition },
    }),
  );
  return dagId;
}

function hintDefinition() {
  return {
    nodes: [
      {
        id: "start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 20, y: 20 },
      },
      {
        id: "load",
        display_name: "Load",
        operator: "bash",
        config: { command: "echo 'XCOM {\"rows\": 42}'" },
        pass_output_to_downstream: true,
        position: { x: 220, y: 20 },
      },
      {
        id: "run_py",
        display_name: "Run Python",
        operator: "python",
        config: { mode: "inline", code: "print('XCOM {\"key\": 1}')" },
        pass_output_to_downstream: true,
        position: { x: 430, y: 20 },
      },
      {
        id: "query",
        display_name: "Query",
        operator: "sql_execute",
        config: { data_source: "warehouse", sql: "SELECT 1", fetch_mode: "scalar" },
        pass_output_to_downstream: true,
        position: { x: 640, y: 20 },
      },
      {
        id: "call",
        display_name: "Call API",
        operator: "http",
        config: { http_connection: "api", method: "GET", path: "/health" },
        pass_output_to_downstream: true,
        position: { x: 640, y: 150 },
      },
    ],
    edges: [
      { source: "start", target: "load" },
      { source: "load", target: "run_py" },
      { source: "run_py", target: "query" },
      { source: "query", target: "call" },
    ],
    variables: [],
  };
}

test("guide drawer scrolls with the mouse wheel and XCom hints link to the guide", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const dagId = await createDraftTask(
    page,
    `E2E hands-on ux hints ${Date.now()}`,
    hintDefinition(),
  );
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(5);

  // AC-1: wheel scrolling inside the Guide drawer moves the drawer body and
  // does not scroll the hidden inspector or zoom the canvas behind it.
  await page.getByTestId("operator-node-load").click();
  const guideButton = page.getByRole("button", { name: "? Guide", exact: true });
  await expect(guideButton).toBeEnabled();
  await guideButton.click();
  const drawer = page.getByTestId("operator-guide-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "This operator" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const panel = drawer.getByRole("tabpanel");
  const metrics = await panel.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  }));
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 40);
  const viewport = page.locator(".react-flow__viewport");
  const transformBefore = await viewport.getAttribute("style");
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  await page.mouse.move(
    panelBox!.x + panelBox!.width / 2,
    panelBox!.y + Math.min(120, panelBox!.height / 2),
  );
  await page.mouse.wheel(0, 260);
  await expect
    .poll(async () => panel.evaluate((element) => element.scrollTop), { timeout: 5_000 })
    .toBeGreaterThan(0);
  expect(await viewport.getAttribute("style")).toBe(transformBefore);
  await drawer.getByRole("button", { name: "Close operator guide" }).click();
  await expect(drawer).toBeHidden();

  // AC-5: operator-specific hints sit under the Advanced XCom switch.
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();
  let hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('stdout line starting with "XCOM "');
  await expect(hint).toContainText(/echo (and|or) printf/);
  await expect(hint.locator("code")).toContainText("echo 'XCOM {\"key\": \"value\"}'");
  await hint.getByRole("button", { name: "View XCom guide" }).click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "This operator" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const xcomSection = drawer.getByTestId("guide-xcom-section");
  await expect(xcomSection).toBeVisible();
  await expect(xcomSection).toContainText("XCom outputs for Bash");
  await expect(xcomSection).toBeFocused();
  const sectionInBody = await xcomSection.evaluate((element) => {
    const body = element.closest('[role="tabpanel"]');
    if (!body) return false;
    const sectionBox = element.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    return sectionBox.top >= bodyBox.top - 1 && sectionBox.top < bodyBox.bottom - 8;
  });
  expect(sectionInBody).toBe(true);
  await drawer.getByRole("button", { name: "Close operator guide" }).click();
  await expect(drawer).toBeHidden();

  await page.getByTestId("operator-node-run_py").click();
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();
  hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toContainText("taskops.push_xcom");
  await expect(hint.locator("code")).toContainText("print('XCOM");

  await page.getByTestId("operator-node-query").click();
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();
  hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toContainText("fetch_mode");
  await expect(hint).toContainText("scalar");
  await expect(hint).toContainText("first_row");

  await page.getByTestId("operator-node-call").click();
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();
  hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toContainText("output_path");
  await expect(hint).toContainText("status_code");
  await expect(hint).toContainText("headers");
});

test("inspector header truncates long operator names and colors every built-in operator", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const longOperator = "custom_operator_with_a_very_long_name_that_keeps_going";
  const nodes: Array<Record<string, unknown>> = BUILDIN_OPERATORS.map((operator, index) => ({
    id: operator === "start" ? "start" : `n_${operator}`,
    display_name: operator,
    operator,
    config: OPERATOR_CONFIGS[operator] ?? {},
    pass_output_to_downstream: false,
    inputs: [],
    position: {
      x: 40 + (index % 5) * 280,
      y: 40 + Math.floor(index / 5) * 140,
    },
  }));
  nodes.push({
    id: "long_plugin",
    display_name: "Long plugin",
    operator: longOperator,
    config: {},
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 40, y: 760 },
  });

  const dagId = await createDraftTask(page, `E2E hands-on ux header ${Date.now()}`, {
    nodes,
    edges: [],
    variables: [],
  });
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(24);

  async function readColors(nodeId: string) {
    return page.evaluate((id) => {
      const node = document.querySelector(`[data-testid="operator-node-${id}"]`);
      const accent = node?.querySelector(".operator-node__accent");
      const stripe = document.querySelector<HTMLElement>(
        '#design-inspector [data-testid="inspector-header-stripe"]',
      );
      const box = stripe?.getBoundingClientRect();
      return {
        canvas: accent ? getComputedStyle(accent).backgroundColor : null,
        stripe: stripe ? getComputedStyle(stripe).backgroundColor : null,
        width: box?.width ?? 0,
        height: box?.height ?? 0,
      };
    }, nodeId);
  }

  const accents: string[] = [];
  for (const operator of BUILDIN_OPERATORS) {
    const nodeId = operator === "start" ? "start" : `n_${operator}`;
    await page.getByTestId(`operator-node-${nodeId}`).click();
    const canvasColor = (await readColors(nodeId)).canvas;
    expect(canvasColor, operator).not.toBeNull();
    expect(canvasColor, operator).not.toBe("rgba(0, 0, 0, 0)");
    await expect
      .poll(async () => (await readColors(nodeId)).stripe, { timeout: 10_000 })
      .toBe(canvasColor);
    const colors = await readColors(nodeId);
    expect(colors.width, operator).toBeGreaterThanOrEqual(3);
    expect(colors.height, operator).toBeGreaterThanOrEqual(20);
    accents.push(colors.stripe!);
  }
  expect(new Set(accents).size).toBe(23);

  // AC-2: a 54-character custom operator name truncates on one line and never
  // overlaps the ? Guide action; the fallback accent matches the canvas node.
  await page.getByTestId("operator-node-long_plugin").click();
  const name = page.locator("#design-inspector .inspector-header__name");
  await expect(name).toHaveText(longOperator);
  await expect(name).toHaveAttribute("title", longOperator);
  const stripe = page.locator('#design-inspector [data-testid="inspector-header-stripe"]');
  await expect(stripe).toBeVisible();
  const customColors = await readColors("long_plugin");
  await expect
    .poll(async () => (await readColors("long_plugin")).stripe, { timeout: 10_000 })
    .toBe(customColors.canvas);
  expect(customColors.canvas).not.toBe("rgba(0, 0, 0, 0)");
  expect(customColors.width).toBeGreaterThanOrEqual(3);
  expect(customColors.height).toBeGreaterThanOrEqual(20);

  const boxes = await page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const nameElement = document.querySelector<HTMLElement>(
      "#design-inspector .inspector-header__name",
    );
    return {
      header: rect("#design-inspector .inspector-header"),
      title: rect("#design-inspector .inspector-header__title"),
      name: rect("#design-inspector .inspector-header__name"),
      actions: rect("#design-inspector .inspector-header__actions"),
      guide: rect('#design-inspector [data-testid="inspector-guide-button"]'),
      nameScrollWidth: nameElement?.scrollWidth ?? 0,
      nameClientWidth: nameElement?.clientWidth ?? 0,
    };
  });
  expect(boxes.header).not.toBeNull();
  expect(boxes.title).not.toBeNull();
  expect(boxes.name).not.toBeNull();
  expect(boxes.actions).not.toBeNull();
  expect(boxes.guide).not.toBeNull();
  expect(boxes.title!.right).toBeLessThanOrEqual(boxes.actions!.left + 0.5);
  expect(boxes.name!.right).toBeLessThanOrEqual(boxes.guide!.left + 0.5);
  expect(boxes.name!.height).toBeLessThanOrEqual(26);
  expect(boxes.nameScrollWidth).toBeGreaterThan(boxes.nameClientWidth);
  expect(boxes.actions!.right).toBeLessThanOrEqual(boxes.header!.right + 0.5);

  // The guide button is still clickable next to the long name.
  await page.getByTestId("inspector-guide-button").click();
  const guideDrawer = page.getByTestId("operator-guide-drawer");
  await expect(guideDrawer).toBeVisible();
  await expect(
    guideDrawer.getByRole("heading", { name: "Plugin unavailable", exact: true, level: 2 }),
  ).toBeVisible();
  await expect(guideDrawer.getByTestId("guide-plugin-fallback")).toContainText(longOperator);
});

test("http_sensor inspector shows its config fields and XCom hint", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const dagId = await createDraftTask(page, `E2E http_sensor inspector ${Date.now()}`, {
    nodes: [
      {
        id: "start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 20, y: 20 },
      },
      {
        id: "poll",
        display_name: "Poll status",
        operator: "http_sensor",
        config: {
          http_connection: "",
          method: "GET",
          path: "/status",
          response_check_mode: "json_path_equals",
          json_path: "data.status",
          expected_value: "completed",
          expected_status: "200",
          poke_interval_seconds: 30,
          request_timeout_seconds: 15,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 220, y: 20 },
      },
    ],
    edges: [{ source: "start", target: "poll" }],
    variables: [],
  });
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.getByTestId("operator-node-poll").click();
  const inspector = page.locator("#design-inspector");
  await expect(inspector).toContainText("HTTP Sensor");
  for (const field of [
    "http_connection",
    "method",
    "path",
    "headers",
    "body",
    "expected_status",
    "response_check_mode",
    "json_path",
    "expected_value",
    "poke_interval_seconds",
    "request_timeout_seconds",
  ]) {
    await expect(inspector.locator(`[data-field="${field}"]`), field).toBeVisible();
  }
  await inspector.getByRole("tab", { name: "Advanced" }).click();
  const hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("status_code");
  await expect(hint).toContainText("matched");
});


test("short_circuit palette, inspector modes, XCom hint, and guide are synced", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const dagId = await createDraftTask(page, `E2E short_circuit inspector ${Date.now()}`, {
    nodes: [
      {
        id: "start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 20, y: 20 },
      },
      {
        id: "produce",
        display_name: "Produce",
        operator: "bash",
        config: { command: "echo 'XCOM {\"ok\": true}'" },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 220, y: 20 },
      },
      {
        id: "gate",
        display_name: "Gate downstream",
        operator: "short_circuit",
        config: {
          mode: "xcom",
          upstream_node_id: "produce",
          key: "ok",
          comparator: "equals",
          value: "true",
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 420, y: 20 },
      },
    ],
    edges: [
      { source: "start", target: "produce" },
      { source: "produce", target: "gate" },
    ],
    variables: [],
  });
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(3);

  // Palette: Control group lists the new built-in.
  const palette = page.getByTestId("operator-palette");
  await palette.getByTestId("operator-palette-search").fill("short");
  const item = palette.getByTestId("operator-palette-item-short_circuit");
  await expect(item).toBeVisible();
  await expect(item).toContainText("Short Circuit");
  await expect(palette.getByText("Control", { exact: true })).toBeVisible();
  await palette.getByTestId("operator-palette-search").fill("");

  await page.getByTestId("operator-node-gate").click();
  const inspector = page.locator("#design-inspector");
  await expect(inspector).toContainText("Short Circuit");
  for (const field of ["mode", "upstream_node_id", "key", "comparator", "value"]) {
    await expect(inspector.locator(`[data-field="${field}"]`), field).toBeVisible();
  }
  await expect(page.getByTestId("short-circuit-condition-hint")).toContainText("all_done");

  // Advanced tab: inline xcom mode keeps the XCom hand-off but hides run limits.
  await inspector.getByRole("tab", { name: "Advanced" }).click();
  const hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("proceed");
  await expect(inspector.locator('[data-field="timeout_seconds"]')).toHaveCount(0);

  // Config tab: mode switch swaps the clean conditional fields.
  await inspector.getByRole("tab", { name: "Config" }).click();
  await chooseSelect(
    inspector.locator('[data-field="mode"]').getByRole("combobox"),
    "Template value (inline)",
  );
  await expect(inspector.locator('[data-field="template"]')).toBeVisible();
  await expect(inspector.locator('[data-field="comparator"]')).toBeVisible();
  await expect(inspector.locator('[data-field="upstream_node_id"]')).toHaveCount(0);

  await chooseSelect(
    inspector.locator('[data-field="mode"]').getByRole("combobox"),
    "SQL query (read-only)",
  );
  await expect(inspector.locator('[data-field="data_source"]')).toBeVisible();
  await expect(inspector.locator('[data-field="check_mode"]')).toBeVisible();
  await expect(inspector.locator('[data-field="sql"]')).toBeVisible();
  await inspector.getByRole("tab", { name: "Advanced" }).click();
  await expect(inspector.locator('[data-field="timeout_seconds"]')).toBeVisible();

  // Operator guide carries the short_circuit documentation.
  await page.goto("/operator-guide?operator=short_circuit");
  const detail = page.getByTestId("guide-operator-detail");
  await expect(detail.getByRole("heading", { name: "Short Circuit", level: 2 })).toBeVisible();
  await expect(detail).toContainText("proceed");
  await detail.getByTestId("guide-notes-limits").locator("summary").click();
  await expect(detail).toContainText("all_done");
});
