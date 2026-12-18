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

async function pickDateTime(
  page: Page,
  label: string,
  ymd: string,
  hour: string,
  minute: string,
) {
  const [year, month, day] = ymd.split("-").map(Number);
  await page.getByRole("button", { name: label }).click();
  const dialog = page.getByRole("dialog", { name: "Choose date and time" });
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
  await page.getByRole("button", { name: "View logs" }).first().click();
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
