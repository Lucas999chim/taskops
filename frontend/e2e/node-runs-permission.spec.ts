import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function json<T = unknown>(response: APIResponse): Promise<T> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return (response.status() === 204 ? null : await response.json()) as T;
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function createPublishedRun(
  page: Page,
  name: string,
  command: string,
  expectedStatus: "success" | "failed",
): Promise<{ dagId: number; runId: number }> {
  const created = await json<{ id: number }>(
    await page.request.post("/api/dags", { data: { name, concurrency: 2 } }),
  );
  await json(
    await page.request.post(`/api/dags/${created.id}/versions`, {
      data: {
        definition: {
          nodes: [
            {
              id: "job",
              display_name: "Job",
              operator: "bash",
              config: { command },
              position: { x: 40, y: 80 },
            },
          ],
          edges: [],
        },
      },
    }),
  );
  const triggered = await json<{ id: number }>(
    await page.request.post(`/api/dags/${created.id}/trigger`, { data: {} }),
  );
  await expect
    .poll(
      async () => {
        const body = await json<{ status: string }>(
          await page.request.get(`/api/runs/${triggered.id}`),
        );
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe(expectedStatus);
  return { dagId: created.id, runId: triggered.id };
}

async function grantTaskRole(
  page: Page,
  dagId: number,
  username: string,
  roleId: number,
) {
  const current = await json<{
    entries: Array<{
      subject_type: string;
      subject_id: string;
      role_id: number;
      effect: string;
    }>;
  }>(await page.request.get(`/api/dags/${dagId}/acls`));
  const entries = current.entries.map((entry) => ({
    subject_type: entry.subject_type,
    subject_id: entry.subject_id,
    role_id: entry.role_id,
    effect: entry.effect,
  }));
  entries.push({
    subject_type: "user",
    subject_id: username,
    role_id: roleId,
    effect: "allow",
  });
  await json(
    await page.request.put(`/api/dags/${dagId}/acls`, { data: { entries } }),
  );
}

test("Admin Roles toggles View node runs independently and unlocks Node Runs without the DAG", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const password = "Pass12345!";
  const taskName = `E2E node runs only ${suffix}`;
  const roleName = `Node Runs Only ${suffix}`;
  const username = `e2e_node_runs_only_${suffix}`;
  const { dagId, runId } = await createPublishedRun(
    page,
    taskName,
    "echo node-runs-only-ok",
    "success",
  );

  const role = await json<{ id: number }>(
    await page.request.post("/api/roles", {
      data: { name: roleName, permissions: ["task.view"] },
    }),
  );
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password, is_global_admin: false },
    }),
  );
  await grantTaskRole(page, dagId, username, role.id);

  // Admin -> Roles exposes the Runs group with the new checkbox and saves it.
  await page.goto("/admin");
  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toContainText("(7)");
  await expect(page.getByRole("tab", { name: "Runs", exact: true })).toContainText("(8)");
  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  const roleRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("button", { name: `Actions for ${roleName}` }) });
  const nodeRunsToggle = roleRow.getByRole("checkbox", { name: "View node runs" });
  await expect(nodeRunsToggle).toBeVisible();
  await expect(nodeRunsToggle).not.toBeChecked();
  await nodeRunsToggle.check();
  await roleRow.getByRole("button", { name: `Actions for ${roleName}` }).click();
  await page.getByTestId(`role-save-${roleName}`).click();
  await expect(roleRow.getByText("Customized", { exact: true })).toHaveCount(0);

  // Reload to prove persistence, then toggle off and back on through the UI.
  await page.reload();
  await page.getByRole("tab", { name: "Roles" }).click();
  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  const reloadedRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("button", { name: `Actions for ${roleName}` }) });
  await expect(
    reloadedRow.getByRole("checkbox", { name: "View node runs" }),
  ).toBeChecked();
  const roles = await json<Array<{ id: number; permissions: string[] }>>(
    await page.request.get("/api/roles"),
  );
  expect(roles.find((row) => row.id === role.id)?.permissions).toContain(
    "task.view_node_runs",
  );

  await reloadedRow.getByRole("checkbox", { name: "View node runs" }).uncheck();
  await reloadedRow.getByRole("button", { name: `Actions for ${roleName}` }).click();
  await page.getByTestId(`role-save-${roleName}`).click();
  await page.reload();
  await page.getByRole("tab", { name: "Roles" }).click();
  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  const offRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("button", { name: `Actions for ${roleName}` }) });
  await expect(offRow.getByRole("checkbox", { name: "View node runs" })).not.toBeChecked();
  await offRow.getByRole("checkbox", { name: "View node runs" }).check();
  await offRow.getByRole("button", { name: `Actions for ${roleName}` }).click();
  await page.getByTestId(`role-save-${roleName}`).click();

  const userContext = await browser.newContext();
  try {
    const userPage = await userContext.newPage();
    await signIn(userPage, username, password);

    // task.view_node_runs without task.view_dag: no DAG on the run page.
    await userPage.goto(`/runs/${runId}`);
    await expect(userPage.getByTestId("run-status")).toHaveAttribute("data-status", "success");
    await expect(userPage.locator(".run-detail-canvas")).toHaveCount(0);
    await expect(
      userPage.getByRole("button", { name: "Retry from node" }),
    ).toHaveCount(0);

    // Node Runs stays available on /runs with the task's node history.
    await userPage.goto("/runs");
    await expect(userPage.getByRole("tablist", { name: "Runs views" })).toBeVisible();
    await userPage.getByRole("tab", { name: "Node Runs", exact: true }).click();
    const nodePanel = userPage.getByRole("tabpanel", { name: "Node Runs" });
    await expect(nodePanel.getByRole("link", { name: taskName }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(nodePanel.getByText("Job").first()).toBeVisible();
    const nodeRunsApi = await userPage.request.get(`/api/node-runs?dag_id=${dagId}`);
    expect(nodeRunsApi.status()).toBe(200);
    const nodeRunsBody = await nodeRunsApi.json();
    expect(nodeRunsBody.items.some((row: { node_id: string }) => row.node_id === "job")).toBe(
      true,
    );
  } finally {
    await userContext.close();
  }

  // Cleanup the isolated custom role and ACL entry.
  await page.request.put(`/api/dags/${dagId}/acls`, { data: { entries: [] } });
  await page.request.delete(`/api/roles/${role.id}`);
});

test("Dashboard omits the Node Runs Clear shortcut without task.view_node_runs", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const password = "Pass12345!";
  const taskName = `E2E clear only ${suffix}`;
  const roleName = `Clear Without Node Runs ${suffix}`;
  const username = `e2e_clear_only_${suffix}`;
  const { dagId } = await createPublishedRun(page, taskName, "exit 5", "failed");

  const role = await json<{ id: number }>(
    await page.request.post("/api/roles", {
      data: { name: roleName, permissions: ["task.view", "task.clear"] },
    }),
  );
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password, is_global_admin: false },
    }),
  );
  await grantTaskRole(page, dagId, username, role.id);

  const userContext = await browser.newContext();
  try {
    const userPage = await userContext.newPage();
    await signIn(userPage, username, password);
    await expect(userPage.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    const taskRow = userPage.getByTestId("dashboard-task").filter({ hasText: taskName });
    await expect(taskRow).toBeVisible({ timeout: 15_000 });
    const issue = userPage.getByTestId("dashboard-issue").filter({ hasText: taskName }).first();
    await expect(issue).toBeVisible();
    await expect(
      userPage.getByRole("link", { name: `Clear nodes for ${taskName}` }),
    ).toHaveCount(0);
    await expect(
      taskRow.getByRole("link", { name: `Runs for ${taskName}` }),
    ).toBeVisible();

    const summary = await json<{
      issues: { recent_runs: Array<{ can_clear: boolean }> };
    }>(await userPage.request.get("/api/dashboard/summary?range=24h"));
    expect(summary.issues.recent_runs.every((row) => row.can_clear === false)).toBe(true);

    await userPage.goto("/runs");
    await expect(userPage.getByRole("heading", { name: "Runs" })).toBeVisible();
    await expect(userPage.getByRole("tablist", { name: "Runs views" })).toHaveCount(0);
  } finally {
    await userContext.close();
  }

  await page.request.put(`/api/dags/${dagId}/acls`, { data: { entries: [] } });
  await page.request.delete(`/api/roles/${role.id}`);
});

test("Runs URL keeps skipped and rescheduled node statuses and falls back from an invalid range", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  await page.goto("/runs?tab=node-runs&status=skipped&status=rescheduled");
  await expect(page.getByRole("tab", { name: "Node Runs", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  const nodeStatus = nodePanel.getByLabel("Status filter");
  await expect(nodeStatus).toContainText("Skipped");
  await expect(nodeStatus).toHaveAttribute("title", "Skipped +1");
  await nodeStatus.click();
  await expect(
    page.locator('[role="option"][data-value="skipped"]'),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.locator('[role="option"][data-value="rescheduled"]'),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.locator('[role="option"][data-value="failed"]'),
  ).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Escape");

  await page.goto("/runs?tab=task-runs&range=999d");
  const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
  await expect(
    taskPanel
      .getByRole("group", { name: "Time range" })
      .getByRole("button", { name: "24h", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
