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

async function waitForRunStatus(page: Page, runId: number, status: string) {
  await expect
    .poll(
      async () => {
        const body = await json<{ status: string }>(
          await page.request.get(`/api/runs/${runId}`),
        );
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe(status);
}

function outputTaskDefinition(output: string) {
  const code = [
    "import os",
    "from pathlib import Path",
    "root = Path(os.environ['TASKOPS_RUN_DIR'])",
    `print('${output}')`,
    `(root / '${output.toLowerCase()}.csv').write_text('id,value\\n1,alpha\\n', encoding='utf-8')`,
  ].join("\n");
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [{ name: "customer", type: "string", required: true, default: "Acme" }],
        position: { x: 40, y: 120 },
      },
      {
        id: "secret_step",
        display_name: "Confidential Step",
        operator: "python",
        config: { code },
        position: { x: 280, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "secret_step" }],
  };
}

async function createPublishedRun(page: Page, name: string, output: string) {
  const created = await json<{ id: number }>(
    await page.request.post("/api/dags", { data: { name, concurrency: 2 } }),
  );
  await json(
    await page.request.post(`/api/dags/${created.id}/versions`, {
      data: { definition: outputTaskDefinition(output) },
    }),
  );
  const triggered = await json<{ id: number }>(
    await page.request.post(`/api/dags/${created.id}/trigger`, {
      data: { inputs: { customer: "Acme" } },
    }),
  );
  await waitForRunStatus(page, triggered.id, "success");
  return { dagId: created.id, runId: triggered.id };
}

async function createUser(page: Page, username: string, password: string) {
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password, is_global_admin: false },
    }),
  );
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

async function expectNoDagView(page: Page, outputLine: string) {
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success");
  await expect(page.locator(".run-detail-canvas")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry from node" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Mark Success", exact: true }),
  ).toHaveCount(0);
  const inputs = page.getByTestId("run-inputs");
  await expect(inputs).toBeVisible();
  await expect(inputs).toContainText("customer");
  await expect(inputs).toContainText("Acme");
  const consoleRegion = page.getByRole("region", { name: "Run log console" });
  await expect(consoleRegion).toContainText(outputLine);
  await expect(consoleRegion).not.toContainText("Confidential Step");
  await expect(consoleRegion).not.toContainText("secret_step");
  await expect(page.locator("body")).not.toContainText("Confidential Step");
}

test("Run DAG permission hides graph, nodes, and node runs for Viewers and Runners", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const pass = "Pass12345!";
  const taskAName = `E2E DAG Task A ${suffix}`;
  const taskBName = `E2E DAG Task B ${suffix}`;
  const viewerName = `e2e_dag_viewer_${suffix}`;
  const runnerName = `e2e_dag_runner_${suffix}`;
  const mixedName = `e2e_dag_mixed_${suffix}`;

  const taskA = await createPublishedRun(page, taskAName, "DAG_OUTPUT_A_OK");
  const taskB = await createPublishedRun(page, taskBName, "TASK_B_OUTPUT_OK");
  const roles = await json<
    Array<{ id: number; name: string; permissions: string[] }>
  >(await page.request.get("/api/roles"));
  const role = (name: string) => {
    const found = roles.find((row) => row.name === name);
    expect(found, `role ${name}`).toBeTruthy();
    return found!;
  };
  expect(role("Viewer").permissions).not.toContain("task.view_dag");
  expect(role("Runner").permissions).not.toContain("task.view_dag");
  expect(role("Operator").permissions).toContain("task.view_dag");
  expect(role("Editor").permissions).toContain("task.view_dag");

  await createUser(page, viewerName, pass);
  await createUser(page, runnerName, pass);
  await createUser(page, mixedName, pass);
  await grantTaskRole(page, taskA.dagId, viewerName, role("Viewer").id);
  await grantTaskRole(page, taskA.dagId, runnerName, role("Runner").id);

  // Mixed permissions: Operator on task A, Runner on task B.
  await grantTaskRole(page, taskA.dagId, mixedName, role("Operator").id);
  await grantTaskRole(page, taskB.dagId, mixedName, role("Runner").id);

  const viewerContext = await browser.newContext();
  const runnerContext = await browser.newContext();
  const mixedContext = await browser.newContext();
  try {
    const viewerPage = await viewerContext.newPage();
    await signIn(viewerPage, viewerName, pass);
    const viewerForbidden: string[] = [];
    viewerPage.on("response", (response) => {
      if (response.status() === 403) {
        viewerForbidden.push(`${response.request().method()} ${response.url()}`);
      }
    });
    await viewerPage.goto(`/runs/${taskA.runId}`);
    await expectNoDagView(viewerPage, "DAG_OUTPUT_A_OK");
    await viewerPage.getByRole("tab", { name: "Artifacts" }).click();
    await expect(viewerPage.getByTestId("run-artifacts")).toContainText("dag_output_a_ok.csv");
    expect(viewerForbidden).toEqual([]);

    await viewerPage.goto("/runs");
    await viewerPage.getByRole("tab", { name: "Node Runs", exact: true }).click();
    const viewerNodePanel = viewerPage.getByRole("tabpanel", { name: "Node Runs" });
    await expect(
      viewerNodePanel.getByText(
        "No node runs visible with your current role permissions.",
      ),
    ).toBeVisible();

    const runnerPage = await runnerContext.newPage();
    await signIn(runnerPage, runnerName, pass);
    await runnerPage.goto(`/runs/${taskA.runId}`);
    await expectNoDagView(runnerPage, "DAG_OUTPUT_A_OK");

    const mixedPage = await mixedContext.newPage();
    await signIn(mixedPage, mixedName, pass);
    await mixedPage.goto(`/runs/${taskA.runId}`);
    await expect(mixedPage.locator(".run-detail-canvas")).toBeVisible();
    await expect(mixedPage.locator(".react-flow__node")).toHaveCount(2);

    await mixedPage.goto(`/runs/${taskB.runId}`);
    await expectNoDagView(mixedPage, "TASK_B_OUTPUT_OK");
    const hiddenB = await json<Record<string, unknown>>(
      await mixedPage.request.get(`/api/runs/${taskB.runId}`),
    );
    expect(hiddenB.definition).toBeUndefined();
    expect(hiddenB.attempts).toEqual([]);
    expect(JSON.stringify(hiddenB)).not.toContain("secret_step");

    await mixedPage.goto("/runs");
    await mixedPage.getByRole("tab", { name: "Node Runs", exact: true }).click();
    const mixedNodePanel = mixedPage.getByRole("tabpanel", { name: "Node Runs" });
    await expect(
      mixedNodePanel.getByRole("link", { name: taskAName }).first(),
    ).toBeVisible();
    await expect(mixedNodePanel.getByText(taskBName)).toHaveCount(0);
    await expect(mixedNodePanel.getByText("Confidential Step")).toBeVisible();

    // Admin -> Roles: the new permission is listed under Runs and applies live.
    await page.goto("/admin");
    await page.getByRole("tab", { name: "Roles" }).click();
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    const runnerRow = page
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name: "Actions for Runner" }) });
    const operatorRow = page
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name: "Actions for Operator" }) });
    const runnerDag = runnerRow.getByRole("checkbox", { name: "View run DAG" });
    await expect(runnerDag).toBeVisible();
    await expect(runnerDag).not.toBeChecked();
    await expect(
      operatorRow.getByRole("checkbox", { name: "View run DAG" }),
    ).toBeChecked();

    await runnerDag.check();
    await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
    await page.getByTestId("role-save-Runner").click();
    await expect(runnerRow.getByText("Customized", { exact: true })).toBeVisible();

    // Same runner session: the next request sees the DAG and node runs.
    await runnerPage.goto(`/runs/${taskA.runId}`);
    await expect(runnerPage.locator(".run-detail-canvas")).toBeVisible();
    await expect(runnerPage.locator(".react-flow__node")).toHaveCount(2);
    await runnerPage.goto("/runs");
    await runnerPage.getByRole("tab", { name: "Node Runs", exact: true }).click();
    await expect(
      runnerPage
        .getByRole("tabpanel", { name: "Node Runs" })
        .getByText("Confidential Step"),
    ).toBeVisible();

    // Reset restores the default without view_dag.
    await page.reload();
    await page.getByRole("tab", { name: "Roles" }).click();
    const resetRunnerRow = page
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name: "Actions for Runner" }) });
    await resetRunnerRow.getByRole("button", { name: "Actions for Runner" }).click();
    await page.getByTestId("role-reset-Runner").click();
    const resetDialog = page.getByRole("dialog");
    await expect(
      resetDialog.getByRole("heading", { name: "Reset Runner to default permissions?" }),
    ).toBeVisible();
    await resetDialog.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(resetDialog).toBeHidden();

    await runnerPage.goto(`/runs/${taskA.runId}`);
    await expectNoDagView(runnerPage, "DAG_OUTPUT_A_OK");
    await runnerPage.goto("/runs");
    await runnerPage.getByRole("tab", { name: "Node Runs", exact: true }).click();
    await expect(
      runnerPage
        .getByRole("tabpanel", { name: "Node Runs" })
        .getByText("No node runs visible with your current role permissions."),
    ).toBeVisible();
  } finally {
    await viewerContext.close();
    await runnerContext.close();
    await mixedContext.close();
  }
});
