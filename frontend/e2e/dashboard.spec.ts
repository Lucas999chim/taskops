import { expect, test, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function logOut(page: Page) {
  await page.getByRole("button", { name: "Log out" }).click();
  // Let the logout round trip finish before starting another sign-in.
  await expect(page).toHaveURL(/\/login$/);
  await expect
    .poll(async () => (await page.context().cookies()).some((cookie) => cookie.name === "session"))
    .toBe(false);
}

function macauToday(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Macau" });
}

function macauDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toLocaleDateString("en-CA", {
    timeZone: "Asia/Macau",
  });
}

async function pickDate(page: Page, label: string, ymd: string) {
  const [year, month, day] = ymd.split("-").map(Number);
  await page.getByRole("button", { name: label }).click();
  const dialog = page.getByRole("dialog", { name: "Choose date" });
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
  await expect(dialog).toBeHidden();
}

async function seedTask(
  page: Page,
  name: string,
  command: string,
  folderId?: number,
): Promise<number> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 5, ...(folderId ? { folder_id: folderId } : {}) },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: {
      definition: {
        nodes: [
          {
            id: "job",
            display_name: "Job",
            operator: "bash",
            config: { command },
            position: { x: 0, y: 0 },
          },
        ],
        edges: [],
      },
    },
  });
  expect(version.status(), await version.text()).toBe(201);
  return dagId;
}

async function triggerAndWait(page: Page, dagId: number, wanted: string) {
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe(wanted);
  return runId;
}

test("admin dashboard shows KPIs, task health, issues and both themes", async ({ page }) => {
  test.setTimeout(180_000);
  const errors = watchErrors(page);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderName = `E2E dashboard health ${suffix}`;
  const folder = await page.request.post("/api/folders", { data: { name: folderName } });
  expect(folder.status(), await folder.text()).toBe(201);
  const folderId = (await folder.json()).id as number;
  const okTask = `E2E dashboard ok ${suffix}`;
  const failTask = `E2E dashboard fail ${suffix}`;
  const okDag = await seedTask(page, okTask, "true", folderId);
  const failDag = await seedTask(page, failTask, "exit 9", folderId);
  await triggerAndWait(page, okDag, "success");
  const failedRun = await triggerAndWait(page, failDag, "failed");

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await chooseSelect(page.getByLabel("Folder filter"), String(folderId));
  await expect(page.getByRole("button", { name: "24h", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  for (const testId of [
    "kpi-total-runs",
    "kpi-success-rate",
    "kpi-failed",
    "kpi-active",
    "kpi-delay",
  ]) {
    await expect(page.getByTestId(testId)).toBeVisible();
  }

  // The failing run raises the banner and both task rows appear.
  const banner = page.getByTestId("failure-banner");
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("link", { name: "View failed runs" })).toBeVisible();

  // One click opens the Runs page already filtered to this window.
  await banner.getByRole("link", { name: "View failed runs" }).click();
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Status filter")).toContainText("Failed");
  // Narrow to this task so the row is on page one even on a busy history.
  await chooseSelect(page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Task filter"), String(failDag));
  await expect(page.getByRole("row", { name: new RegExp(failTask) })).toBeVisible({
    timeout: 20_000,
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await chooseSelect(page.getByLabel("Folder filter"), String(folderId));

  const okRow = page.getByTestId("dashboard-task").filter({ hasText: okTask });
  const failRow = page.getByTestId("dashboard-task").filter({ hasText: failTask });
  await expect(okRow).toBeVisible();
  await expect(failRow).toBeVisible();
  await expect(okRow.getByText("Succeeded").first()).toBeVisible();
  await expect(failRow.getByText("Failed").first()).toBeVisible();
  // Exact Macau timestamp (YYYY-MM-DD HH:mm:ss) or "Never run" on the row.
  await expect(
    failRow.getByText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/).first(),
  ).toBeVisible();

  // The failed run is listed with its node error and opens the run detail.
  const issue = page.getByTestId("dashboard-issue").filter({ hasText: failTask }).first();
  await expect(issue).toBeVisible();
  await expect(issue).toContainText("Node job failed");
  await expect(issue.getByRole("link", { name: `Open run ${failedRun}` })).toBeVisible();

  // Admin sees the system health card.
  await expect(page.getByTestId("system-health")).toBeVisible();
  await expect(page.getByTestId("system-health")).toContainText("Queue depth");

  // 7d keeps the same data in a wider window.
  await page.getByRole("button", { name: "7d", exact: true }).click();
  await expect(page.getByRole("button", { name: "7d", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(failRow).toBeVisible();

  // 30d asks the API for the 30-day window and keeps the results visible.
  const thirtyResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/dashboard/summary?") &&
      new URL(response.url()).searchParams.get("range") === "30d" &&
      response.ok(),
  );
  await page.getByRole("button", { name: "30d", exact: true }).click();
  const thirtyBody = (await (await thirtyResponse).json()) as {
    range: { kind: string; from: string; to: string };
  };
  expect(thirtyBody.range.kind).toBe("30d");
  const thirtyDaysMs = Date.parse(thirtyBody.range.to) - Date.parse(thirtyBody.range.from);
  expect(thirtyDaysMs).toBeGreaterThanOrEqual(29 * 86_400_000);
  expect(thirtyDaysMs).toBeLessThanOrEqual(31 * 86_400_000);
  await expect(page.getByRole("button", { name: "30d", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page).toHaveURL(/range=30d/);
  await expect(failRow).toBeVisible();

  // Custom calendar picker uses Macau dates; today includes the new runs.
  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await pickDate(page, "From date", macauToday());
  await pickDate(page, "To date", macauToday());
  await expect(failRow).toBeVisible();
  await expect(page.getByText(/Macau time ·/)).toBeVisible();

  // An old custom range has no runs; the matrix keeps the task but shows no
  // activity in range, and the failure alert disappears.
  await pickDate(page, "From date", "2020-01-01");
  await pickDate(page, "To date", "2020-01-01");
  await expect(page.getByTestId("kpi-total-runs")).toContainText("0");
  await expect(page.getByTestId("failure-banner")).toHaveCount(0);
  await expect(failRow).toContainText("(0 in range)");

  // Back to 24h for the theme check.
  await page.getByRole("button", { name: "24h", exact: true }).click();
  await expect(page).not.toHaveURL(/range=/);
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByTestId("dashboard-task").filter({ hasText: failTask })).toBeVisible();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  expect(errors).toEqual([]);
});

test("dashboard Run pre-fills configured parameter defaults", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const name = `E2E defaults ${suffix}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 2 },
  });
  expect(created.status(), await created.text()).toBe(201);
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
            inputs: [
              {
                name: "name",
                type: "string",
                required: true,
                default: "Ada",
              },
              {
                name: "greeting",
                type: "select",
                required: true,
                options: ["Hello", "Hi"],
                default: "Hello",
              },
              {
                name: "repeat",
                type: "number",
                required: true,
                default: 2,
              },
              {
                name: "excited",
                type: "boolean",
                required: false,
                default: true,
              },
            ],
          },
          {
            id: "run",
            display_name: "Run",
            operator: "bash",
            config: { command: "true" },
            position: { x: 260, y: 0 },
          },
        ],
        edges: [{ source: "start", target: "run" }],
      },
    },
  });
  expect(version.status(), await version.text()).toBe(201);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await page.getByLabel("Search tasks").fill(name);
  const row = page.getByTestId("dashboard-task").filter({ hasText: name });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Run", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("label").filter({ hasText: "name" }).locator("input")).toHaveValue(
    "Ada",
  );
  await expect(dialog.locator("label").filter({ hasText: "repeat" }).locator("input")).toHaveValue(
    "2",
  );
  await expect(dialog.getByText("Hello", { exact: true })).toBeVisible();
  await expect(dialog.getByText("true", { exact: true })).toBeVisible();

  // Submitting without edits uses those defaults in the queued run.
  await dialog.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByText(/Run \d+ triggered/)).toBeVisible({ timeout: 20_000 });

  let runId = 0;
  await expect
    .poll(
      async () => {
        const body = (await (
          await page.request.get(`/api/runs?dag_id=${dagId}`)
        ).json()) as { items: Array<{ id: number }> };
        runId = body.items[0]?.id ?? 0;
        return runId;
      },
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);
  const run = (await (await page.request.get(`/api/runs/${runId}`)).json()) as {
    inputs: Array<{ name: string; value?: unknown }>;
  };
  const values = Object.fromEntries(run.inputs.map((input) => [input.name, input.value]));
  expect(values).toMatchObject({
    name: "Ada",
    greeting: "Hello",
    repeat: 2,
    excited: true,
  });
});

test.describe("dashboard long window in Macau", () => {
  test.use({ timezoneId: "Asia/Macau" });

  test("dashboard Custom rejects ranges over 90 days and opens failed runs for a valid window", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const name = `E2E long window ${suffix}`;
    const dagId = await seedTask(page, name, "exit 9");
    const runId = await triggerAndWait(page, dagId, "failed");

    await page.goto("/");
    await page.getByRole("button", { name: "Custom", exact: true }).click();
    const invalidSummaryRequests: string[] = [];
    const onRequest = (request: { url(): string }) => {
      if (request.url().includes("/api/dashboard/summary?")) {
        invalidSummaryRequests.push(request.url());
      }
    };
    page.on("request", onRequest);
    await pickDate(page, "From date", macauDaysAgo(100));
    await pickDate(page, "To date", macauToday());
    await expect(
      page.getByRole("alert").filter({ hasText: "Custom ranges are limited to 90 days" }).first(),
    ).toBeVisible();
    await expect(page.getByTestId("failure-banner")).toHaveCount(0);
    await expect(page.getByTestId("dashboard-task").filter({ hasText: name })).toHaveCount(0);
    expect(
      invalidSummaryRequests.some((url) => new URL(url).searchParams.get("date_from") === macauDaysAgo(100)),
    ).toBe(false);
    page.off("request", onRequest);

    // An inverted deep-linked custom range explains the error without querying.
    await page.goto(
      "/?range=custom&from=2026-01-10&to=2026-01-01",
    );
    await expect(
      page.getByRole("alert").filter({ hasText: "The end date cannot be before the start date" }).first(),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // A valid 30-day window still opens its failed runs (clamped inside the Runs 90-day cap).
    await page.goto("/?range=custom&from=" + macauDaysAgo(30) + "&to=" + macauToday());
    await expect(page.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("failure-banner")).toBeVisible();
    await page.getByRole("link", { name: "View failed runs" }).click();

    await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
    await expect(
      page.getByRole("alert").filter({ hasText: "Custom ranges are limited to 90 days" }),
    ).toHaveCount(0);
    await chooseSelect(
      page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Task filter"),
      String(dagId),
    );
    await expect(
      page
        .getByRole("row")
        .filter({ has: page.getByRole("link", { name: `${runId}`, exact: true }) }),
    ).toBeVisible();
  });
});

test("restricted viewer only sees its granted task and no admin widgets", async ({ page }) => {
  test.setTimeout(180_000);
  const errors = watchErrors(page);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderName = `E2E dashboard folder ${suffix}`;
  const folder = await page.request.post("/api/folders", { data: { name: folderName } });
  expect(folder.status(), await folder.text()).toBe(201);
  const folderId = (await folder.json()).id as number;
  const visibleName = `E2E dashboard visible ${suffix}`;
  const hiddenName = `E2E dashboard hidden ${suffix}`;
  const visibleDag = await seedTask(page, visibleName, "true", folderId);
  const hiddenDag = await seedTask(page, hiddenName, "exit 4");
  await triggerAndWait(page, visibleDag, "success");
  await triggerAndWait(page, hiddenDag, "failed");

  const viewer = `e2e-dash-viewer-${suffix}`;
  const password = "secret123";
  const createdUser = await page.request.post("/api/local-users", {
    data: { username: viewer, password, is_global_admin: false },
  });
  expect(createdUser.status(), await createdUser.text()).toBe(201);
  const roles = (await (await page.request.get("/api/roles")).json()) as Array<{
    id: number;
    name: string;
  }>;
  const viewerRole = roles.find((row) => row.name === "Viewer");
  expect(viewerRole).toBeTruthy();
  const granted = await page.request.put(`/api/dags/${visibleDag}/acls`, {
    data: {
      entries: [
        {
          subject_type: "user",
          subject_id: viewer,
          role_id: viewerRole!.id,
          effect: "allow",
        },
      ],
    },
  });
  expect(granted.status(), await granted.text()).toBe(200);

  await logOut(page);
  await signIn(page, viewer, password);

  const visibleRow = page.getByTestId("dashboard-task").filter({ hasText: visibleName });
  await expect(visibleRow).toBeVisible();
  await expect(page.getByTestId("dashboard-task").filter({ hasText: hiddenName })).toHaveCount(0);
  // Viewer: no trigger, no design, no system health, no clear action.
  await expect(visibleRow.getByRole("button", { name: "Run", exact: true })).toHaveCount(0);
  await expect(visibleRow.getByRole("link", { name: "Design" })).toHaveCount(0);
  await expect(page.getByTestId("system-health")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Clear nodes for/ })).toHaveCount(0);
  // The folder filter lists only the folder the viewer may see.
  await page.getByLabel("Folder filter").click();
  await expect(page.getByRole("option", { name: folderName })).toBeVisible();
  await page.keyboard.press("Escape");

  expect(errors).toEqual([]);
});

test("user without any task access gets a friendly empty dashboard", async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const username = `e2e-dash-empty-${suffix}`;
  const password = "secret123";
  const created = await page.request.post("/api/local-users", {
    data: { username, password, is_global_admin: false },
  });
  expect(created.status(), await created.text()).toBe(201);

  await logOut(page);
  await signIn(page, username, password);

  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByText("No tasks are shared with you")).toBeVisible();
  await expect(page.getByTestId("failure-banner")).toHaveCount(0);
  await expect(page.getByTestId("system-health")).toHaveCount(0);
  await expect(page.getByTestId("kpi-total-runs")).toContainText("0");

  expect(errors).toEqual([]);
});

test("dashboard Runs and Clear links preserve 7d, 30d and Custom ranges", async ({ page }) => {
  test.setTimeout(240_000);
  const errors = watchErrors(page);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderName = `E2E dashboard range ${suffix}`;
  const taskName = `E2E dashboard range task ${suffix}`;
  const folder = await page.request.post("/api/folders", { data: { name: folderName } });
  expect(folder.status(), await folder.text()).toBe(201);
  const folderId = (await folder.json()).id as number;
  const dagId = await seedTask(page, taskName, "exit 7", folderId);
  await triggerAndWait(page, dagId, "failed");

  async function openDashboard(search: string) {
    await page.goto(`/${search}`);
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await chooseSelect(page.getByLabel("Folder filter"), String(folderId));
    await expect(
      page.getByTestId("dashboard-task").filter({ hasText: taskName }),
    ).toBeVisible();
    const issue = page.getByTestId("dashboard-issue").filter({ hasText: taskName }).first();
    await expect(issue).toBeVisible();
    return issue;
  }

  async function expectTaskRunsRange(rangeLabel: "7d" | "30d" | "Custom") {
    await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
    const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
    await expect(taskPanel).toBeVisible();
    await expect(
      taskPanel
        .getByRole("group", { name: "Time range" })
        .getByRole("button", { name: rangeLabel, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  }

  async function expectNodeRunsRange(rangeLabel: "7d" | "30d" | "Custom") {
    await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Node Runs", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
    await expect(nodePanel).toBeVisible();
    await expect(
      nodePanel
        .getByRole("group", { name: "Time range" })
        .getByRole("button", { name: rangeLabel, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  }

  for (const kind of ["7d", "30d"] as const) {
    let issue = await openDashboard(`?range=${kind}`);
    await page
      .getByTestId("dashboard-task")
      .filter({ hasText: taskName })
      .getByRole("link", { name: `Runs for ${taskName}` })
      .click();
    await expectTaskRunsRange(kind);
    let params = new URLSearchParams(new URL(page.url()).search);
    expect(params.get("dag_id")).toBe(String(dagId));
    expect(params.get("range")).toBe(kind);

    issue = await openDashboard(`?range=${kind}`);
    await issue.getByRole("link", { name: `Clear nodes for ${taskName}` }).click();
    await expectNodeRunsRange(kind);
    params = new URLSearchParams(new URL(page.url()).search);
    expect(params.get("tab")).toBe("node-runs");
    expect(params.get("dag_id")).toBe(String(dagId));
    expect(params.get("range")).toBe(kind);
  }

  const custom = `?range=custom&from=${macauDaysAgo(2)}&to=${macauToday()}`;
  let issue = await openDashboard(custom);
  await page
    .getByTestId("dashboard-task")
    .filter({ hasText: taskName })
    .getByRole("link", { name: `Runs for ${taskName}` })
    .click();
  await expectTaskRunsRange("Custom");
  let params = new URLSearchParams(new URL(page.url()).search);
  expect(params.get("dag_id")).toBe(String(dagId));
  expect(params.get("range")).toBeNull();
  expect(params.get("started_from")).toBeTruthy();
  expect(params.get("started_to")).toBeTruthy();
  await expect(
    page
      .getByRole("tabpanel", { name: "Task Runs" })
      .getByRole("row")
      .filter({ hasText: taskName })
      .first(),
  ).toBeVisible({ timeout: 15_000 });

  issue = await openDashboard(custom);
  await issue.getByRole("link", { name: `Clear nodes for ${taskName}` }).click();
  await expectNodeRunsRange("Custom");
  params = new URLSearchParams(new URL(page.url()).search);
  expect(params.get("tab")).toBe("node-runs");
  expect(params.get("dag_id")).toBe(String(dagId));
  expect(params.get("range")).toBeNull();
  expect(params.get("started_from")).toBeTruthy();
  expect(params.get("started_to")).toBeTruthy();
  await expect(
    page
      .getByRole("tabpanel", { name: "Node Runs" })
      .getByRole("link", { name: taskName })
      .first(),
  ).toBeVisible({ timeout: 15_000 });

  expect(errors).toEqual([]);
});
