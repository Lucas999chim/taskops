import { expect, test, type APIResponse, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function ok(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
}

async function pick(page: Page, pill: Locator, values: string[]) {
  await pill.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  for (const value of values) {
    await page.locator(`[role="option"][data-value="${value}"]`).click();
  }
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
}

function chainDefinition() {
  const node = (id: string, label: string) => ({
    id,
    display_name: label,
    operator: "bash",
    config: { command: "true" },
  });
  return {
    nodes: [node("start", "Start"), node("extract", "Extract")],
    edges: [{ source: "start", target: "extract" }],
  };
}

async function cleanup(page: Page, path: string) {
  const response = await page.request.delete(path);
  // Already removed by the test itself.
  if (response.status() === 404) return;
  // The backend intentionally keeps a task that has run history (HTTP 409,
  // "task has runs and cannot be deleted"). Only DAG cleanup may tolerate it;
  // every other non-2xx status is surfaced instead of being swallowed.
  if (response.status() === 409 && path.startsWith("/api/dags/")) return;
  const body = await response.text().catch(() => "");
  expect(
    response.ok(),
    `Cleanup DELETE ${path} failed with HTTP ${response.status()} ${body}`.trim(),
  ).toBeTruthy();
}

test("audit faceted filters support multi-select, option search, chips, dates, and clear all", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const plainKey = `E2E_FACET_AUDIT_${suffix}`;
  const secretKey = `E2E_FACET_AUDIT_SECRET_${suffix}`;
  const created: number[] = [];
  try {
    for (const [key, secret] of [
      [plainKey, false],
      [secretKey, true],
    ] as const) {
      const response = await page.request.post("/api/variables", {
        data: { key, value: "value", is_secret: secret, description: "audit facet fixture" },
      });
      await ok(response);
      created.push(((await response.json()) as { id: number }).id);
    }

    await page.goto("/admin?tab=audit");
    const bar = page.getByTestId("audit-filter-bar");
    await expect(bar).toBeVisible();

    // Multi-select actor + action: OR inside one field, AND across fields.
    await bar.getByLabel("Filter by actor").click();
    const actorSearch = page.getByLabel("Search actor options");
    await actorSearch.fill("admin");
    await page.locator('[role="option"][data-value="admin"]').click();
    await page.getByRole("button", { name: "Done", exact: true }).click();

    await bar.getByLabel("Filter by action").click();
    await page.getByLabel("Search action options").fill("variable_created");
    await expect(page.locator('[role="option"]')).toHaveCount(1);
    await page.locator('[role="option"][data-value="variable_created"]').click();
    await page.getByRole("button", { name: "Done", exact: true }).click();

    const chips = page.getByTestId("active-filter-chips");
    await expect(chips).toContainText("Actor: admin");
    await expect(chips).toContainText("Action: Variable created");
    await expect
      .poll(async () => page.getByRole("row").filter({ hasText: "Variable created" }).count())
      .toBeGreaterThan(0);

    // Clicking a chip reopens its popover; Escape closes it.
    await chips
      .getByRole("button", { name: "Action: Variable created", exact: true })
      .click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);

    // Removing one chip keeps the other field.
    await chips.getByRole("button", { name: "Remove Actor: admin chip" }).click();
    await expect(chips).not.toContainText("Actor: admin");
    await expect(chips).toContainText("Action: Variable created");

    // The audit time-range presets sit in the filter bar with no All option.
    const timeRange = bar.getByRole("group", { name: "Time range" });
    await expect(timeRange.getByRole("button", { name: "Last 7 days", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(timeRange.getByRole("button", { name: "All", exact: true })).toHaveCount(0);
    await timeRange.getByRole("button", { name: "Last 24 hours", exact: true }).click();
    await expect(timeRange.getByRole("button", { name: "Last 24 hours", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Search field clear button and Clear all reset everything, including time.
    const search = bar.getByLabel("Search audit entries");
    await search.fill(plainKey);
    await expect(page.getByRole("row").filter({ hasText: plainKey }).first()).toBeVisible();
    await expect(chips).toContainText("Search: ");
    await bar.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toHaveValue("");
    await chips.getByRole("button", { name: "Clear all" }).click();
    await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
    await expect(timeRange.getByRole("button", { name: "Last 7 days", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  } finally {
    for (const id of created) await cleanup(page, `/api/variables/${id}`);
  }
});

test("task runs and node runs facet pills combine multiple values and clear from the empty state", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const names = [`E2E facet runs A ${suffix}`, `E2E facet runs B ${suffix}`];
  const dags: number[] = [];
  const runs: number[] = [];
  try {
    for (const name of names) {
      const created = await page.request.post("/api/dags", {
        data: { name, concurrency: 4 },
      });
      await ok(created);
      const dagId = ((await created.json()) as { id: number }).id;
      dags.push(dagId);
      const version = await page.request.post(`/api/dags/${dagId}/versions`, {
        data: { definition: chainDefinition() },
      });
      await ok(version);
      const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
        data: {},
      });
      await ok(triggered);
      const runId = ((await triggered.json()) as { id: number }).id;
      runs.push(runId);
      await expect
        .poll(
          async () => {
            const response = await page.request.get(`/api/runs/${runId}`);
            return ((await response.json()) as { status: string }).status;
          },
          { timeout: 45_000 },
        )
        .toBe("success");
    }

    await page.goto("/runs");
    const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
    const taskBar = taskPanel.getByTestId("filter-bar");
    await expect(taskBar).toBeVisible();

    // Select both tasks through the searchable multi-select popover.
    await taskBar.getByLabel("Task filter").click();
    await page.getByLabel("Search task options").fill(`E2E facet runs`);
    await page.locator(`[role="option"][data-value="${dags[0]}"]`).click();
    await page.locator(`[role="option"][data-value="${dags[1]}"]`).click();
    await expect(taskBar.getByLabel("Task filter")).toContainText("2");
    await page.getByRole("button", { name: "Done", exact: true }).click();
    const taskChips = page.getByTestId("active-filter-chips");
    await expect(taskChips).toContainText(`Task: E2E facet runs A ${suffix}`);
    await expect(taskChips).toContainText(`Task: E2E facet runs B ${suffix}`);
    await expect(
      taskChips.locator('[data-chip-field="task"]'),
    ).toHaveCount(2);
    for (const runId of runs) {
      await expect(taskPanel.getByRole("link", { name: String(runId), exact: true })).toBeVisible();
    }

    // Two statuses are OR-ed; the status options carry dots and counts.
    await taskBar.getByLabel("Status filter").click();
    const successOption = page.locator('[role="option"][data-value="success"]');
    await expect(successOption.locator("span[aria-hidden='true']").last()).toBeVisible();
    await successOption.click();
    await page.locator('[role="option"][data-value="failed"]').click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByTestId("active-filter-chips")).toContainText(
      "Status: Succeeded",
    );
    await expect(page.getByTestId("active-filter-chips")).toContainText(
      "Status: Failed",
    );
    await expect(taskPanel.getByRole("link", { name: String(runs[0]), exact: true })).toBeVisible();

    // A trigger/status combination with no matches shows the friendly empty state.
    await taskBar.getByLabel("Status filter").click();
    await page.locator('[role="option"][data-value="success"]').click();
    await page.locator('[role="option"][data-value="failed"]').click();
    await page.locator('[role="option"][data-value="cancelled"]').click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(taskPanel.getByText("No runs match these filters")).toBeVisible();
    await taskPanel.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
    await expect(taskPanel.getByRole("link", { name: String(runs[0]), exact: true })).toBeVisible();

    // Node Runs: Task, Operator, Status and Trigger multi-select.
    await page.getByRole("tab", { name: "Node Runs" }).click();
    const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
    const nodeBar = nodePanel.getByTestId("filter-bar");
    await pick(page, nodeBar.getByLabel("Task filter"), [String(dags[0])]);
    await pick(page, nodeBar.getByLabel("Operator filter"), ["bash"]);
    await pick(page, nodeBar.getByLabel("Status filter"), ["success"]);
    await pick(page, nodeBar.getByLabel("Trigger filter"), ["manual"]);
    const nodeChips = page.getByTestId("active-filter-chips");
    await expect(nodeChips).toContainText(`Task: E2E facet runs A ${suffix}`);
    await expect(nodeChips).toContainText("Operator: Bash");
    await expect(nodeChips).toContainText("Status: Succeeded");
    await expect(nodeChips).toContainText("Trigger: Manual");
    await expect(
      nodePanel.getByRole("checkbox", { name: `Select node Extract in run ${runs[0]}` }),
    ).toBeVisible();
    await nodeChips.getByRole("button", { name: "Clear all" }).click();
    await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
  } finally {
    for (const dagId of dags) await cleanup(page, `/api/dags/${dagId}`);
  }
});

test("connections, variables, and users use the shared filter bar with legacy tab links and dark mode", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const sourceName = `E2E facet source ${suffix}`;
  const plainKey = `E2E_FACET_VAR_${suffix}`;
  const secretKey = `E2E_FACET_SECRET_${suffix}`;
  const localUser = `e2e-facet-local-${suffix}`;
  const ldapUser = `e2e-facet-ldap-${suffix}`;
  const cleanups: string[] = [];
  try {
    // Legacy ?tab=http deep link seeds the Type multi-select.
    await page.goto("/connections?tab=http");
    await expect(page.getByRole("heading", { name: "Connections" })).toBeVisible();
    const connBar = page.getByTestId("connections-filter-bar");
    await expect(connBar.getByLabel("Type filter")).toContainText("HTTP");
    await expect(page.getByTestId("active-filter-chips")).toContainText("Type: HTTP");

    const source = await page.request.post("/api/data-sources", {
      data: {
        name: sourceName,
        jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
        driver: "postgresql",
        username: "orchestrator",
        password: "change-me",
      },
    });
    await ok(source);
    cleanups.push(`/api/data-sources/${((await source.json()) as { id: number }).id}`);

    await page.getByRole("button", { name: "Clear all" }).click();
    await expect(page).toHaveURL(/\/connections$/);
    await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
    const search = connBar.getByLabel("Search connections");
    await search.fill(sourceName);
    await expect(page.getByRole("row").filter({ hasText: sourceName })).toBeVisible();

    await pick(page, connBar.getByLabel("Type filter"), ["sources"]);
    await expect(page.getByTestId("active-filter-chips")).toContainText("Type: Data sources");
    await pick(page, connBar.getByLabel("Scope filter"), ["global"]);
    await pick(page, connBar.getByLabel("Status filter"), ["idle"]);
    const connChips = page.getByTestId("active-filter-chips");
    await expect(connChips).toContainText("Scope: Global");
    await expect(connChips).toContainText("Status: Not tested");
    await expect(page.getByRole("row").filter({ hasText: sourceName })).toBeVisible();

    // Dark and light themes both keep the portal popover usable.
    await page.getByRole("button", { name: "Dark theme" }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
    await connBar.getByLabel("Type filter").click();
    const darkBg = await page
      .getByTestId("facet-popover")
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Light theme" }).click();
    await connBar.getByLabel("Type filter").click();
    const lightBg = await page
      .getByTestId("facet-popover")
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(darkBg).not.toBe(lightBg);
    await page.keyboard.press("Escape");
    await connChips.getByRole("button", { name: "Clear all" }).click();
    await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
    await expect(search).toHaveValue("");

    // Variables: Kind + Scope multi-select with search.
    for (const [key, secret] of [
      [plainKey, false],
      [secretKey, true],
    ] as const) {
      const response = await page.request.post("/api/variables", {
        data: { key, value: "value", is_secret: secret, description: "facet fixture" },
      });
      await ok(response);
      cleanups.push(`/api/variables/${((await response.json()) as { id: number }).id}`);
    }
    await page.goto("/variables");
    const varBar = page.getByTestId("variables-filter-bar");
    await expect(varBar).toBeVisible();
    await varBar.getByLabel("Search variables").fill(`E2E_FACET_`);
    await pick(page, varBar.getByLabel("Kind filter"), ["secret"]);
    await expect(page.getByTestId("active-filter-chips")).toContainText("Kind: Secret");
    await expect(page.getByRole("row").filter({ hasText: secretKey })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: plainKey })).toHaveCount(0);
    await pick(page, varBar.getByLabel("Scope filter"), ["global"]);
    await expect(page.getByTestId("active-filter-chips")).toContainText("Scope: Global");
    await varBar.getByRole("button", { name: "Clear all" }).click();
    await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
    await expect(varBar.getByLabel("Search variables")).toHaveValue("");
    await expect(page.getByRole("row").filter({ hasText: plainKey })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: secretKey })).toBeVisible();

    // Users: pending LDAP allowlist rows are found by Source=LDAP and Enabled.
    const local = await page.request.post("/api/local-users", {
      data: { username: localUser, password: "secret123", is_global_admin: false },
    });
    await ok(local);
    cleanups.push(`/api/local-users/${((await local.json()) as { id: number }).id}`);
    const whitelist = await page.request.post("/api/login-whitelist", {
      data: { username: ldapUser },
    });
    await ok(whitelist);
    cleanups.push(`/api/login-whitelist/${((await whitelist.json()) as { id: number }).id}`);

    await page.goto("/admin?tab=users");
    const usersBar = page.getByTestId("users-filter-bar");
    await expect(usersBar).toBeVisible();
    await pick(page, usersBar.getByLabel("Source filter"), ["ldap"]);
    await pick(page, usersBar.getByLabel("Enabled filter"), ["enabled"]);
    await pick(page, usersBar.getByLabel("Admin filter"), ["standard"]);
    await usersBar.getByLabel("Search users").fill(ldapUser);
    await expect(page.getByTestId("active-filter-chips")).toContainText("Source: LDAP");
    await expect(page.getByTestId("active-filter-chips")).toContainText("Enabled: Enabled");
    await expect(page.getByTestId("active-filter-chips")).toContainText("Admin: Standard");
    const pendingRow = page.getByRole("row").filter({ hasText: ldapUser });
    await expect(pendingRow).toBeVisible();
    await expect(pendingRow).toContainText("LDAP");
    await expect(pendingRow).toContainText("Pending");

    await usersBar.getByRole("button", { name: "Clear all" }).click();
    await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
    await expect(usersBar.getByLabel("Search users")).toHaveValue("");
  } finally {
    for (const path of cleanups.reverse()) await cleanup(page, path);
  }
});
