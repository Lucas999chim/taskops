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

async function pickDateTime(
  target: Page | Locator,
  label: string,
  ymd: string,
  hour: string,
  minute: string,
) {
  const [year, month, day] = ymd.split("-").map(Number);
  await target.getByRole("button", { name: label }).click();
  const owner =
    typeof (target as Locator).page === "function"
      ? (target as Locator).page()
      : (target as Page);
  const dialog = owner.getByRole("dialog", { name: "Choose date and time" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Month", { exact: true }).selectOption(String(month));
  await dialog.getByLabel("Year", { exact: true }).selectOption(String(year));
  const dayLabel = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
  await dialog.getByRole("button", { name: dayLabel }).click();
  await dialog.getByLabel("Hour", { exact: true }).selectOption(hour);
  await dialog.getByLabel("Minute", { exact: true }).selectOption(minute);
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog).toBeHidden();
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

test("Runs custom datetime picker is English and caps the window at 90 days", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.goto("/runs");
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();

  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await pickDateTime(page, "Started from", "2020-01-01", "00", "00");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Macau" });
  await pickDateTime(page, "Started to", today, "23", "59");
  await expect(page.getByText("Custom ranges are limited to 90 days")).toBeVisible();
  await expect(page.getByRole("button", { name: "Started from" })).toContainText("00:00");

  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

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
  await chooseSelect(page.getByRole("tabpanel", { name: "Node Runs" }).getByLabel("Task filter"), String(dagId));
  const rowChecks = page.getByRole("checkbox", { name: /^Select node / });
  const extractRow = page.getByRole("checkbox", {
    name: `Select node Extract in run ${runId}`,
  });
  const loadRow = page.getByRole("checkbox", {
    name: `Select node Load in run ${runId}`,
  });
  await expect(rowChecks).toHaveCount(3);
  await expect(extractRow).toBeVisible();

  // Exact Macau timestamps and the error column are present on every row.
  await expect(page.getByRole("columnheader", { name: "Started" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Finished" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Error" })).toBeVisible();
  const extractLine = page.getByRole("row").filter({ has: extractRow });
  await expect(extractLine.getByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/).first()).toBeVisible();

  // Selecting Custom shows Reset before any date is filled in.
  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reset" })).toBeVisible();
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await page.getByLabel("Node filter").fill("Load");
  await expect(loadRow).toBeVisible();
  await expect(extractRow).toHaveCount(0);
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(rowChecks.first()).toBeVisible();
  await chooseSelect(page.getByRole("tabpanel", { name: "Node Runs" }).getByLabel("Task filter"), String(dagId));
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
  await expect(page).toHaveURL(/\/runs\?tab=task-runs$/);
  await expect(page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Task filter")).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Status filter")).toBeVisible();
});

test("Runs time filter has no All and rejects a custom window over 90 days", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/runs");
  const range = page.getByRole("group", { name: "Time range" });
  await expect(range.getByRole("button", { name: "24h", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(range.getByRole("button", { name: "All", exact: true })).toHaveCount(0);
  await expect(range.getByRole("button", { name: "30d", exact: true })).toBeVisible();

  await range.getByRole("button", { name: "Custom", exact: true }).click();
  await pickDateTime(page, "Started from", "2026-01-01", "00", "00");
  await pickDateTime(page, "Started to", "2026-04-02", "00", "00");
  await expect(page.getByRole("alert").filter({ hasText: "Custom ranges are limited to 90 days" })).toBeVisible();

  await pickDateTime(page, "Started to", "2026-04-01", "00", "00");
  await expect(page.getByRole("alert").filter({ hasText: "Custom ranges are limited to 90 days" })).toHaveCount(0);
});

test("clearing one node keeps every other node in the table and log console", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const name = `E2E clear keeps graph ${Date.now()}`;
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

  const cleared = await page.request.post(`/api/runs/${runId}/clear`, {
    data: {
      confirm_text: "I understand there is no automatic rollback, and I confirm.",
      cascade: false,
      node_id: "extract",
    },
  });
  expect(cleared.status(), await cleared.text()).toBe(200);

  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 40_000 },
    )
    .toBe("success");

  const nodeRuns = await (
    await page.request.get(`/api/node-runs?kind=formal&dag_id=${dagId}`)
  ).json();
  const nodeIds = new Set(nodeRuns.items.map((row: { node_id: string }) => row.node_id));
  expect(nodeIds).toEqual(new Set(["start", "extract", "load"]));

  await page.goto("/runs?tab=node-runs");
  await chooseSelect(
    page.getByRole("tabpanel", { name: "Node Runs" }).getByLabel("Task filter"),
    String(dagId),
  );
  await expect(
    page.getByRole("tabpanel", { name: "Node Runs" }).getByRole("checkbox", {
      name: /^Select node /,
    }),
  ).toHaveCount(3);

  // The run list progress also keeps all three nodes after the partial clear.
  await page.goto("/runs");
  const runRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: `${runId}`, exact: true }) });
  await expect(runRow.getByRole("cell").nth(3)).toContainText("3/3");

  // The task console keeps a segment per node with its last log.
  await page.goto(`/tasks/${dagId}`);
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: /^Actions for run / }).first().click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page.getByText(new RegExp(`^Run ${runId}$`))).toBeVisible();
  await expect(page.getByRole("button", { name: /\[bash\] Start/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /\[bash\] Extract/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /\[bash\] Load/ })).toBeVisible();
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(page.locator(".attempt-log").first()).toBeVisible();
});

test("Task Runs shows exact Macau timestamps, node progress, and a queue delay badge", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const name = `E2E task columns ${Date.now()}`;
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

  await page.goto("/runs");
  await expect(page.getByRole("columnheader", { name: "Nodes" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Scheduled" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Started" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Finished" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Trigger" })).toBeVisible();

  const runRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: `${runId}`, exact: true }) });
  const cells = runRow.getByRole("cell");
  await expect(cells.nth(3)).toContainText("3/3");
  await expect(cells.nth(6)).toHaveText(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
  );
  await expect(cells.nth(7)).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  await expect(cells.nth(8)).toContainText("Manual · ");

  // The tooltip carries the full Macau timestamp and relative time.
  await cells.nth(6).hover();
  await expect(
    page.getByRole("tooltip").filter({ hasText: "Asia/Macau" }).first(),
  ).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} Asia\/Macau · /);

  // Narrow viewports scroll the table inside its card.
  await page.setViewportSize({ width: 820, height: 900 });
  const scrolls = await page
    .locator('[data-slot="table-container"]')
    .first()
    .evaluate((element) => getComputedStyle(element).overflowX);
  expect(scrolls).toBe("auto");

  // A scheduled run that started 42s late shows the amber delay badge.
  await page.route("**/api/runs?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const first = Array.isArray(body.items) ? body.items[0] : null;
    if (first) {
      const started = Date.parse(first.started_at ?? first.created_at);
      first.scheduled = true;
      first.scheduled_for = new Date(started - 42_000).toISOString();
      first.queue_delay_ms = 42_000;
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  const delayed = page.getByRole("row").filter({ hasText: "+42s" });
  await expect(delayed).toBeVisible();
  await expect(delayed).toContainText("Schedule");
  await expect(
    delayed.getByRole("cell").nth(5).getByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
  ).toBeVisible();
});

test("Invalid custom ranges clear stale Task Runs and Node Runs rows", async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  const name = `E2E invalid range ${Date.now()}`;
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

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Macau" });
  const shiftDay = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toLocaleDateString("en-CA", {
      timeZone: "Asia/Macau",
    });
  const yesterday = shiftDay(-1);
  const tomorrow = shiftDay(1);

  await page.goto(`/runs?tab=task-runs&dag_id=${dagId}`);
  const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
  const taskRunLink = taskPanel.getByRole("link", { name: String(runId), exact: true });
  await expect(taskRunLink).toBeVisible({ timeout: 20_000 });
  const taskRange = taskPanel.getByRole("group", { name: "Time range" });
  await taskRange.getByRole("button", { name: "Custom", exact: true }).click();

  // End before start: the error shows and the previously loaded rows disappear.
  await pickDateTime(taskPanel, "Started from", tomorrow, "00", "00");
  await pickDateTime(taskPanel, "Started to", today, "00", "00");
  await expect(
    taskPanel.getByRole("alert").filter({ hasText: "The end cannot be before the start" }),
  ).toBeVisible();
  await expect(taskRunLink).toHaveCount(0);

  // A range over 90 days is also rejected and keeps the stale rows cleared.
  await pickDateTime(taskPanel, "Started from", "2020-01-01", "00", "00");
  await pickDateTime(taskPanel, "Started to", today, "00", "00");
  await expect(
    taskPanel.getByRole("alert").filter({ hasText: "Custom ranges are limited to 90 days" }),
  ).toBeVisible();
  await expect(taskRunLink).toHaveCount(0);

  // A valid range reloads the list normally.
  await pickDateTime(taskPanel, "Started from", yesterday, "00", "00");
  await pickDateTime(taskPanel, "Started to", tomorrow, "23", "59");
  await expect(taskPanel.getByRole("alert")).toHaveCount(0);
  await expect(taskRunLink).toBeVisible({ timeout: 20_000 });

  // Node Runs behaves the same way.
  await page.getByRole("tab", { name: "Node Runs" }).click();
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  const nodeRunLink = nodePanel.getByRole("link", { name: String(runId), exact: true }).first();
  await expect(nodeRunLink).toBeVisible({ timeout: 20_000 });
  const nodeRange = nodePanel.getByRole("group", { name: "Time range" });
  await nodeRange.getByRole("button", { name: "Custom", exact: true }).click();
  await pickDateTime(nodePanel, "Started from", tomorrow, "00", "00");
  await pickDateTime(nodePanel, "Started to", today, "00", "00");
  await expect(
    nodePanel.getByRole("alert").filter({ hasText: "The end cannot be before the start" }),
  ).toBeVisible();
  await expect(nodePanel.getByRole("link", { name: String(runId), exact: true })).toHaveCount(0);

  await pickDateTime(nodePanel, "Started from", yesterday, "00", "00");
  await pickDateTime(nodePanel, "Started to", tomorrow, "23", "59");
  await expect(nodePanel.getByRole("alert")).toHaveCount(0);
  await expect(nodeRunLink).toBeVisible({ timeout: 20_000 });
});

test("Task Runs fits all nine columns at 1280px without horizontal scrolling", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const name = `E2E task table 1280 ${Date.now()}`;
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

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/runs?tab=task-runs&dag_id=${dagId}`);
  const panel = page.getByRole("tabpanel", { name: "Task Runs" });
  const headers = [
    "Status",
    "Run",
    "Task",
    "Nodes",
    "Duration",
    "Scheduled",
    "Started",
    "Finished",
    "Trigger",
  ];
  for (const header of headers) {
    await expect(panel.getByRole("columnheader", { name: header, exact: true })).toBeVisible();
  }
  const runRow = panel
    .getByRole("link", { name: String(runId), exact: true })
    .locator("xpath=ancestor::tr");
  await expect(runRow).toBeVisible({ timeout: 20_000 });

  const checkNoOverflow = async () => {
    const sizes = await panel.locator('[data-slot="table-container"]').evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(sizes.scrollWidth, "Task Runs table horizontal overflow").toBeLessThanOrEqual(
      sizes.clientWidth + 1,
    );
    const pageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(pageOverflow, "page horizontal overflow").toBeLessThanOrEqual(1);
    const tableBox = await panel.locator("table").boundingBox();
    const triggerBox = await runRow.getByRole("cell").nth(8).boundingBox();
    expect(tableBox).not.toBeNull();
    expect(triggerBox).not.toBeNull();
    expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(
      tableBox!.x + tableBox!.width + 1,
    );
  };
  await checkNoOverflow();

  // Scheduled, Started, and Finished stay single-line full timestamps at 1280px.
  const checkTimestamp = async (cell: Locator) => {
    const stamp = cell.locator("span.font-mono").first();
    await expect(stamp).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const metrics = await stamp.evaluate((element) => {
      const cell = element.closest("td")?.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return {
        whiteSpace: getComputedStyle(element).whiteSpace,
        rects: element.getClientRects().length,
        height: box.height,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        insideCell: cell
          ? box.left >= cell.left - 1 && box.right <= cell.right + 1
          : false,
      };
    });
    expect(metrics.whiteSpace).toBe("nowrap");
    expect(metrics.rects).toBe(1);
    expect(metrics.height).toBeLessThan(24);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
    expect(metrics.insideCell, "timestamp must stay inside its cell").toBe(true);
  };
  await checkTimestamp(runRow.getByRole("cell").nth(6));
  await checkTimestamp(runRow.getByRole("cell").nth(7));

  // A scheduled row with a queue-delay badge also keeps every column visible.
  await page.route("**/api/runs?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const first = Array.isArray(body.items) ? body.items[0] : null;
    if (first) {
      first.scheduled = true;
      first.scheduled_for = first.started_at ?? first.created_at;
      first.queue_delay_ms = 42_000;
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  const delayedRow = panel.getByRole("row").filter({ hasText: "+42s" });
  await expect(delayedRow).toBeVisible({ timeout: 20_000 });
  await checkTimestamp(delayedRow.getByRole("cell").nth(5));
  await checkTimestamp(delayedRow.getByRole("cell").nth(6));
  await checkTimestamp(delayedRow.getByRole("cell").nth(7));
  await expect(delayedRow.getByRole("cell").nth(8)).toContainText("Schedule");
  await checkNoOverflow();
});

test("Task Runs keeps skipped node counts on one compact line at 1440px", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const name = `E2E task table 1440 ${Date.now()}`;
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

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/runs?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const first = Array.isArray(body.items)
      ? body.items.find((item: { id: number }) => item.id === runId)
      : null;
    if (first) {
      first.nodes_total = 3;
      first.nodes_succeeded = 2;
      first.nodes_skipped = 1;
      first.nodes_failed = 0;
      first.nodes_running = 0;
    }
    await route.fulfill({ response, json: body });
  });

  await page.goto(`/runs?tab=task-runs&dag_id=${dagId}`);
  const panel = page.getByRole("tabpanel", { name: "Task Runs" });
  const runRow = panel
    .getByRole("link", { name: String(runId), exact: true })
    .locator("xpath=ancestor::tr");
  await expect(runRow).toBeVisible({ timeout: 20_000 });
  const nodesCell = runRow.getByRole("cell").nth(3);
  await expect(nodesCell).toContainText("2/3");
  await expect(nodesCell.getByText("· 1 skipped", { exact: true })).toBeVisible();

  const metrics = await nodesCell.evaluate((cell) => {
    const spans = Array.from(cell.querySelectorAll("span"));
    const skippedSpan = spans.find((item) => item.textContent?.trim() === "· 1 skipped");
    const baseSpan = spans.find((item) => item.textContent?.trim() === "2/3");
    const container = cell.querySelector('[data-testid="node-progress"]');
    if (!skippedSpan || !baseSpan || !container) return null;
    const cellBox = cell.getBoundingClientRect();
    const skippedBox = skippedSpan.getBoundingClientRect();
    const baseBox = baseSpan.getBoundingClientRect();
    const containerBox = container.getBoundingClientRect();
    return {
      skippedWhiteSpace: getComputedStyle(skippedSpan).whiteSpace,
      baseWhiteSpace: getComputedStyle(baseSpan).whiteSpace,
      skippedRects: skippedSpan.getClientRects().length,
      baseRects: baseSpan.getClientRects().length,
      sameLine: Math.abs(baseBox.top - skippedBox.top) <= 2,
      insideCell: skippedBox.right <= cellBox.right + 1,
      containerHeight: containerBox.height,
      lineHeight: parseFloat(getComputedStyle(skippedSpan).lineHeight) || 16,
      scrollWidth: cell.scrollWidth,
      clientWidth: cell.clientWidth,
    };
  });
  expect(metrics).not.toBeNull();
  expect(metrics!.skippedWhiteSpace).toBe("nowrap");
  expect(metrics!.baseWhiteSpace).toBe("nowrap");
  expect(metrics!.skippedRects).toBe(1);
  expect(metrics!.baseRects).toBe(1);
  expect(metrics!.sameLine, "skipped count shares a line with the node total").toBe(true);
  expect(metrics!.insideCell, "skipped count stays inside the Nodes cell").toBe(true);
  expect(metrics!.containerHeight).toBeLessThan(metrics!.lineHeight * 2);
  expect(metrics!.scrollWidth).toBeLessThanOrEqual(metrics!.clientWidth + 1);

  const tableSizes = await panel.locator('[data-slot="table-container"]').evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(
    tableSizes.scrollWidth,
    "Task Runs table horizontal overflow at 1440px",
  ).toBeLessThanOrEqual(tableSizes.clientWidth + 1);
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(pageOverflow).toBeLessThanOrEqual(1);
});

test("Task Runs Nodes column keeps multi-fragment counts on one line at 1280px and 1440px", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const name = `E2E task nodes fragments ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 10 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: chainDefinition() },
  });
  expect(version.status()).toBe(201);

  const runIds: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
    expect(triggered.status()).toBe(201);
    runIds.push((await triggered.json()).id as number);
  }
  await expect
    .poll(
      async () => {
        const statuses = await Promise.all(
          runIds.map(async (id) => (await (await page.request.get(`/api/runs/${id}`)).json()).status),
        );
        return statuses.every((status) => status === "success");
      },
      { timeout: 90_000 },
    )
    .toBe(true);

  const scenarios = [
    {
      id: runIds[0]!,
      total: 3,
      succeeded: 2,
      failed: 0,
      skipped: 1,
      running: 1,
      fragments: ["2/3", "· 1 skipped", "· 1 running"],
    },
    {
      id: runIds[1]!,
      total: 3,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      running: 0,
      fragments: ["1 ok · 1 fail", "· 1 skipped"],
    },
    {
      id: runIds[2]!,
      total: 12,
      succeeded: 10,
      failed: 0,
      skipped: 2,
      running: 0,
      fragments: ["10/12", "· 2 skipped"],
    },
  ] as const;

  await page.route("**/api/runs?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (Array.isArray(body.items)) {
      for (const scenario of scenarios) {
        const item = body.items.find((row: { id: number }) => row.id === scenario.id);
        if (!item) continue;
        item.nodes_total = scenario.total;
        item.nodes_succeeded = scenario.succeeded;
        item.nodes_failed = scenario.failed;
        item.nodes_skipped = scenario.skipped;
        item.nodes_running = scenario.running;
      }
    }
    await route.fulfill({ response, json: body });
  });

  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/runs?tab=task-runs&dag_id=${dagId}`);
    const panel = page.getByRole("tabpanel", { name: "Task Runs" });
    for (const scenario of scenarios) {
      const row = panel
        .getByRole("link", { name: String(scenario.id), exact: true })
        .locator("xpath=ancestor::tr");
      await expect(row).toBeVisible({ timeout: 20_000 });
      const nodesCell = row.getByRole("cell").nth(3);
      for (const fragment of scenario.fragments) {
        await expect(nodesCell.getByText(fragment, { exact: true })).toBeVisible();
      }
      const metrics = await nodesCell.evaluate((cell, fragments) => {
        const container = cell.querySelector<HTMLElement>('[data-testid="node-progress"]');
        if (!container) return null;
        const cellBox = cell.getBoundingClientRect();
        const containerBox = container.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(container).lineHeight) || 16;
        const leafSpans = Array.from(container.querySelectorAll<HTMLElement>("span")).filter(
          (span) => span.children.length === 0,
        );
        const measured = fragments.map((fragment) => {
          const span = leafSpans.find((item) => item.textContent?.trim() === fragment);
          if (!span) {
            return {
              fragment,
              found: false,
              whiteSpace: "",
              lineTops: [],
              textLineSpread: 0,
              rects: 0,
              height: 0,
              top: 0,
              bottom: 0,
              left: 0,
              right: 0,
            };
          }
          const range = document.createRange();
          range.selectNodeContents(span);
          const textTops = Array.from(range.getClientRects()).map((rect) => rect.top);
          const box = span.getBoundingClientRect();
          return {
            fragment,
            found: true,
            whiteSpace: getComputedStyle(span).whiteSpace,
            lineTops: textTops,
            textLineSpread:
              textTops.length > 0 ? Math.max(...textTops) - Math.min(...textTops) : 0,
            rects: span.getClientRects().length,
            height: box.height,
            top: box.top,
            bottom: box.bottom,
            left: box.left,
            right: box.right,
          };
        });
        return {
          cellScrollWidth: cell.scrollWidth,
          cellClientWidth: cell.clientWidth,
          containerScrollWidth: container.scrollWidth,
          containerClientWidth: container.clientWidth,
          containerHeight: containerBox.height,
          containerWhiteSpace: getComputedStyle(container).whiteSpace,
          cellBox: {
            left: cellBox.left,
            right: cellBox.right,
            top: cellBox.top,
            bottom: cellBox.bottom,
          },
          lineHeight,
          measured,
        };
      }, [...scenario.fragments]);

      expect(metrics, `Nodes metrics at ${width}px for run ${scenario.id}`).not.toBeNull();
      expect(metrics!.containerWhiteSpace).toBe("nowrap");
      expect(metrics!.containerHeight).toBeLessThan(metrics!.lineHeight * 2);
      expect(metrics!.containerScrollWidth).toBeLessThanOrEqual(metrics!.containerClientWidth + 1);
      expect(metrics!.cellScrollWidth).toBeLessThanOrEqual(metrics!.cellClientWidth + 1);
      expect(metrics!.measured[0]?.found).toBe(true);
      const firstTop = metrics!.measured[0]!.top;
      for (const fragment of metrics!.measured) {
        expect(fragment.found, `${fragment.fragment} rendered at ${width}px`).toBe(true);
        if (!fragment.found) continue;
        expect(fragment.whiteSpace, `${fragment.fragment} nowrap at ${width}px`).toBe("nowrap");
        expect(fragment.lineTops.length, `${fragment.fragment} has text rects at ${width}px`).toBeGreaterThan(0);
        expect(
          fragment.textLineSpread,
          `${fragment.fragment} stays on one line at ${width}px`,
        ).toBeLessThanOrEqual(1);
        expect(fragment.rects, `${fragment.fragment} span stays one box at ${width}px`).toBe(1);
        expect(fragment.height, `${fragment.fragment} line height at ${width}px`).toBeLessThan(
          metrics!.lineHeight * 1.6,
        );
        expect(
          Math.abs(fragment.top - firstTop),
          `${fragment.fragment} shares the row with the first fragment at ${width}px`,
        ).toBeLessThanOrEqual(2);
        expect(fragment.left, `${fragment.fragment} inside cell left at ${width}px`).toBeGreaterThanOrEqual(
          metrics!.cellBox.left - 1,
        );
        expect(fragment.right, `${fragment.fragment} inside cell right at ${width}px`).toBeLessThanOrEqual(
          metrics!.cellBox.right + 1,
        );
        expect(fragment.top, `${fragment.fragment} inside cell top at ${width}px`).toBeGreaterThanOrEqual(
          metrics!.cellBox.top - 1,
        );
        expect(fragment.bottom, `${fragment.fragment} inside cell bottom at ${width}px`).toBeLessThanOrEqual(
          metrics!.cellBox.bottom + 1,
        );
      }
    }

    const tableSizes = await panel.locator('[data-slot="table-container"]').evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(
      tableSizes.scrollWidth,
      `Task Runs table horizontal overflow at ${width}px`,
    ).toBeLessThanOrEqual(tableSizes.clientWidth + 1);
    const pageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(pageOverflow, `page horizontal overflow at ${width}px`).toBeLessThanOrEqual(1);
  }
});

test("Node Runs shows failure error summaries with terminal timestamps", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  const name = `E2E node errors ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 10 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: {
      definition: {
        nodes: [
          {
            id: "start",
            display_name: "Start",
            operator: "start",
            config: {},
            position: { x: 0, y: 0 },
          },
          {
            id: "fail",
            display_name: "Fail loudly",
            operator: "bash",
            config: { command: "exit 3" },
            position: { x: 200, y: 0 },
          },
        ],
        edges: [{ source: "start", target: "fail" }],
        variables: [],
      },
    },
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
    .toBe("failed");

  const nodes = await (
    await page.request.get(`/api/node-runs?kind=formal&dag_id=${dagId}`)
  ).json();
  const failedNode = nodes.items.find(
    (item: { status: string }) => item.status === "failed",
  );
  expect(failedNode?.error_summary).toBeTruthy();

  await page.goto("/runs?tab=node-runs");
  await chooseSelect(page.getByRole("tabpanel", { name: "Node Runs" }).getByLabel("Task filter"), String(dagId));
  const failedRow = page.getByRole("row").filter({
    has: page.getByRole("checkbox", {
      name: `Select node Fail loudly in run ${runId}`,
    }),
  });
  await expect(failedRow).toContainText(String(failedNode.error_summary));
  await expect(failedRow.getByRole("cell").nth(7)).toHaveText(
    /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|—)$/,
  );
  await expect(failedRow.getByRole("cell").nth(8)).toHaveText(
    /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|—)$/,
  );
  await expect(failedRow.getByRole("cell").nth(9)).not.toHaveText("—");
});
