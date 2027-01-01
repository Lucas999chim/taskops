import { expect, test, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function expectCompactTimeRange(
  group: Locator,
  labels: string[],
  pressedLabel: string,
) {
  await expect(group).toBeVisible();
  await expect(group.locator("svg")).toHaveCount(0);
  const buttons = group.getByRole("button");
  await expect(buttons).toHaveCount(labels.length);
  for (const label of labels) {
    const button = group.getByRole("button", { name: label, exact: true });
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
  }
  await expect(
    group.getByRole("button", { name: pressedLabel, exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
}

async function expectRangeFitsViewport(group: Locator, width: number, label: string) {
  const metrics = await group.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const parent = element.parentElement;
    const parentBox = parent?.getBoundingClientRect();
    return {
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      width: box.width,
      height: box.height,
      parentLeft: parentBox?.left ?? 0,
      parentRight: parentBox?.right ?? 0,
      parentOverflow: parent ? parent.scrollWidth - parent.clientWidth : 0,
      buttons: Array.from(element.querySelectorAll("button")).map((button) => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height, disabled: button.disabled };
      }),
    };
  });
  expect(metrics.width, `${label}: time range width`).toBeGreaterThan(0);
  expect(metrics.left, `${label}: clipped left`).toBeGreaterThanOrEqual(0);
  expect(metrics.right, `${label}: clipped right`).toBeLessThanOrEqual(width + 1);
  expect(metrics.parentLeft, `${label}: exceeds parent left`).toBeGreaterThanOrEqual(0);
  expect(metrics.parentRight, `${label}: exceeds parent right`).toBeLessThanOrEqual(width + 1);
  expect(metrics.parentOverflow, `${label}: parent horizontal overflow`).toBeLessThanOrEqual(1);
  for (const button of metrics.buttons) {
    expect(button.width, `${label}: button width`).toBeGreaterThan(0);
    expect(button.height, `${label}: button height`).toBeGreaterThan(0);
    expect(button.disabled, `${label}: button disabled`).toBe(false);
  }
}

test("Audit Log, Dashboard and Runs share compact icon-free time range presets", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  // Audit Log: 24h / 7d / 30d / Custom, default 7d.
  await page.goto("/admin?tab=audit");
  const auditRange = page
    .getByTestId("audit-filter-bar")
    .getByRole("group", { name: "Time range" });
  await expectCompactTimeRange(auditRange, ["24h", "7d", "30d", "Custom"], "7d");

  // Dashboard: 24h / 7d / 30d / Custom, default 24h; 30d queries the API and the URL.
  const initialDashboard = page.waitForResponse(
    (response) =>
      response.url().includes("/api/dashboard/summary?") &&
      new URL(response.url()).searchParams.get("range") === "24h",
  );
  await page.goto("/");
  await initialDashboard;
  const dashboardRange = page.getByRole("group", { name: "Time range" });
  await expectCompactTimeRange(dashboardRange, ["24h", "7d", "30d", "Custom"], "24h");

  const response30 = page.waitForResponse(
    (response) =>
      response.url().includes("/api/dashboard/summary?") &&
      new URL(response.url()).searchParams.get("range") === "30d" &&
      response.ok(),
  );
  await dashboardRange.getByRole("button", { name: "30d", exact: true }).click();
  const payload30 = (await (await response30).json()) as {
    range: { kind: string; from: string; to: string };
    kpis: { total_runs: number };
  };
  expect(payload30.range.kind).toBe("30d");
  expect(typeof payload30.kpis.total_runs).toBe("number");
  await expect(
    dashboardRange.getByRole("button", { name: "30d", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/range=30d/);
  await expect(page.getByTestId("kpi-total-runs")).toBeVisible();

  // Deep links keep working: range=7d selects 7d and asks the API for 7d.
  const deepLink7 = page.waitForResponse(
    (response) =>
      response.url().includes("/api/dashboard/summary?") &&
      new URL(response.url()).searchParams.get("range") === "7d" &&
      response.ok(),
  );
  await page.goto("/?range=7d");
  await deepLink7;
  await expect(
    page.getByRole("group", { name: "Time range" }).getByRole("button", { name: "7d", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  // Runs Task and Node panels: 1h / 6h / 24h / 7d / 30d / Custom, default 24h.
  await page.goto("/runs?tab=task-runs");
  const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
  const taskRange = taskPanel.getByRole("group", { name: "Time range" });
  await expectCompactTimeRange(
    taskRange,
    ["1h", "6h", "24h", "7d", "30d", "Custom"],
    "24h",
  );
  await page.getByRole("tab", { name: "Node Runs" }).click();
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  const nodeRange = nodePanel.getByRole("group", { name: "Time range" });
  await expectCompactTimeRange(
    nodeRange,
    ["1h", "6h", "24h", "7d", "30d", "Custom"],
    "24h",
  );
});

test("time range controls stay clickable without overflowing at 1024px and 375px", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  for (const width of [1024, 375]) {
    await page.setViewportSize({ width, height: 900 });

    await page.goto("/");
    const dashboardRange = page.getByRole("group", { name: "Time range" });
    await expect(dashboardRange).toBeVisible();
    await expectRangeFitsViewport(dashboardRange, width, `${width}px dashboard`);
    const dashboard30 = page.waitForResponse(
      (response) =>
        response.url().includes("/api/dashboard/summary?") &&
        new URL(response.url()).searchParams.get("range") === "30d",
    );
    await dashboardRange.getByRole("button", { name: "30d", exact: true }).click();
    await dashboard30;
    await expect(
      dashboardRange.getByRole("button", { name: "30d", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    await page.goto("/admin?tab=audit");
    const auditRange = page
      .getByTestId("audit-filter-bar")
      .getByRole("group", { name: "Time range" });
    await expect(auditRange).toBeVisible();
    await expectRangeFitsViewport(auditRange, width, `${width}px audit log`);
    await auditRange.getByRole("button", { name: "30d", exact: true }).click();
    await expect(
      auditRange.getByRole("button", { name: "30d", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    await page.goto("/runs?tab=task-runs");
    const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
    const taskRange = taskPanel.getByRole("group", { name: "Time range" });
    await expect(taskRange).toBeVisible();
    await expectRangeFitsViewport(taskRange, width, `${width}px task runs`);
    await taskRange.getByRole("button", { name: "7d", exact: true }).click();
    await expect(
      taskRange.getByRole("button", { name: "7d", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("tab", { name: "Node Runs" }).click();
    const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
    const nodeRange = nodePanel.getByRole("group", { name: "Time range" });
    await expect(nodeRange).toBeVisible();
    await expectRangeFitsViewport(nodeRange, width, `${width}px node runs`);
    await nodeRange.getByRole("button", { name: "Custom", exact: true }).click();
    await expect(
      nodeRange.getByRole("button", { name: "Custom", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
  }
});
