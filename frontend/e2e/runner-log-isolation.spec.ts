import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function json(response: APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function waitForFailedRun(page: Page, runId: number) {
  await expect
    .poll(
      async () => {
        const body = (await json(await page.request.get(`/api/runs/${runId}`))) as {
          status: string;
        };
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe("failed");
}

test("Runner sees statuses and user output only while Admin can toggle All logs / Output only", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const dagName = `E2E log isolation ${suffix}`;
  const runnerUser = `e2e_runner_${suffix}`;
  const runnerPass = "RunnerPass123!";

  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: dagName, concurrency: 2 },
    }),
  );
  const dagId = created.id as number;

  const definition = {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        position: { x: 40, y: 120 },
      },
      {
        id: "py_ok",
        display_name: "Python Report",
        operator: "python",
        config: {
          code: [
            "import sys",
            "print('E2E_USER_PRINT_OK_42')",
            "print('E2E_STDERR_SECRET_99', file=sys.stderr)",
          ].join("\n"),
        },
        position: { x: 260, y: 120 },
      },
      {
        id: "bash_ok",
        display_name: "Bash Echo",
        operator: "bash",
        config: {
          command: "echo 'E2E_BASH_USER_OK'; echo 'E2E_BASH_ERR_SECRET_88' >&2",
        },
        position: { x: 500, y: 120 },
      },
      {
        id: "py_fail",
        display_name: "Python Failing",
        operator: "python",
        config: {
          code: "raise RuntimeError('E2E_TRACEBACK_SECRET_77')",
        },
        position: { x: 740, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "py_ok" },
      { source: "py_ok", target: "bash_ok" },
      { source: "bash_ok", target: "py_fail" },
    ],
    variables: [],
  };

  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition },
    }),
  );

  // Create Runner user and grant Runner ACL on this task.
  await json(
    await page.request.post("/api/local-users", {
      data: {
        username: runnerUser,
        password: runnerPass,
        is_global_admin: false,
      },
    }),
  );
  // This spec exercises log-channel isolation with the DAG visible; the
  // default no-DAG behavior for Runner is covered by run-dag-permission.spec.
  const runnerRole = (await json(
    await page.request.post("/api/roles", {
      data: {
        name: `E2E Runner DAG Observer ${suffix}`,
        permissions: [
          "task.view",
          "task.view_dag",
          "task.view_node_runs",
          "task.download_artifacts",
          "task.trigger",
        ],
      },
    }),
  )) as { id: number };
  await json(
    await page.request.put(`/api/dags/${dagId}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: runnerUser,
            role_id: runnerRole.id,
            effect: "allow",
          },
        ],
      },
    }),
  );

  // Trigger and wait for the run to finish with failure on py_fail.
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runBody = (await triggered.json()) as {
    id: number;
    attempts: Array<{ id: number; node_id: string }>;
  };
  const runId = runBody.id;
  await waitForFailedRun(page, runId);

  const finalRun = (await json(await page.request.get(`/api/runs/${runId}`))) as {
    attempts: Array<{ id: number; node_id: string; status: string }>;
  };
  const pyOkAttemptId = finalRun.attempts.find((a) => a.node_id === "py_ok")!.id;
  const pyFailAttemptId = finalRun.attempts.find((a) => a.node_id === "py_fail")!.id;

  // --- Admin checks: toggle exists on /tasks log console & /runs/{id} ---
  await page.goto(`/tasks/${dagId}`);
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: /^Actions for run / }).first().click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page.getByText(new RegExp(`^Run ${runId}$`))).toBeVisible();
  const consoleSection = page.getByRole("region", { name: "Run log console" });
  await expect(consoleSection).toBeVisible();
  await expect(consoleSection.getByTestId("log-view-all")).toBeVisible();
  await expect(consoleSection.getByTestId("log-view-output")).toBeVisible();
  await expect(consoleSection).toContainText("E2E_USER_PRINT_OK_42");
  await expect(consoleSection).toContainText("E2E_STDERR_SECRET_99");
  await expect(consoleSection).toContainText("E2E_TRACEBACK_SECRET_77");

  await consoleSection.getByTestId("log-view-output").click();
  await expect(consoleSection).toContainText("E2E_USER_PRINT_OK_42");
  await expect(consoleSection).toContainText("E2E_BASH_USER_OK");
  await expect(consoleSection).not.toContainText("E2E_STDERR_SECRET_99");
  await expect(consoleSection).not.toContainText("E2E_BASH_ERR_SECRET_88");
  await expect(consoleSection).not.toContainText("E2E_TRACEBACK_SECRET_77");
  await expect(consoleSection).not.toContainText("[USER]");

  // Run Detail page toggle for Admin
  await page.goto(`/runs/${runId}?node=py_ok&attempt=${pyOkAttemptId}`);
  await expect(page.getByTestId("log-view-all")).toBeVisible();
  await expect(page.getByTestId("log-view-output")).toBeVisible();
  await expect(page.locator(".run-console__log")).toContainText("E2E_USER_PRINT_OK_42");
  await expect(page.locator(".run-console__log")).toContainText("E2E_STDERR_SECRET_99");

  await page.getByTestId("log-view-output").click();
  await expect(page.locator(".run-console__log")).toContainText("E2E_USER_PRINT_OK_42");
  await expect(page.locator(".run-console__log")).not.toContainText("E2E_STDERR_SECRET_99");

  // --- Runner checks in isolated browser context ---
  const runnerCtx = await browser.newContext();
  const runnerPage = await runnerCtx.newPage();
  try {
    await signIn(runnerPage, runnerUser, runnerPass);

    // Direct API bypass probes as Runner
    const logAll = await json(
      await runnerPage.request.get(
        `/api/runs/${runId}/attempts/${pyOkAttemptId}/log?view=all`,
      ),
    );
    expect(logAll.can_view_technical_logs).toBe(false);
    expect(logAll.view).toBe("output");
    expect(logAll.content).toContain("E2E_USER_PRINT_OK_42");
    expect(logAll.content).not.toContain("E2E_STDERR_SECRET_99");
    expect(logAll.content).not.toContain("started python");

    const dlResp = await runnerPage.request.get(
      `/api/runs/${runId}/attempts/${pyOkAttemptId}/log?download=true&view=all`,
    );
    expect(dlResp.ok()).toBeTruthy();
    const dlText = await dlResp.text();
    expect(dlText).toContain("E2E_USER_PRINT_OK_42");
    expect(dlText).not.toContain("E2E_STDERR_SECRET_99");

    const failDlResp = await runnerPage.request.get(
      `/api/runs/${runId}/attempts/${pyFailAttemptId}/log?download=true&view=all`,
    );
    expect(failDlResp.ok()).toBeTruthy();
    expect(await failDlResp.text()).not.toContain("E2E_TRACEBACK_SECRET_77");

    const nodeRuns = await json(
      await runnerPage.request.get(`/api/node-runs?dag_id=${dagId}`),
    );
    const failRow = nodeRuns.items.find(
      (r: { node_id: string }) => r.node_id === "py_fail",
    );
    expect(failRow.status).toBe("failed");
    expect(failRow.error_summary).not.toContain("E2E_TRACEBACK_SECRET_77");

    // UI check: /tasks workspace log console
    await runnerPage.goto(`/tasks/${dagId}`);
    await runnerPage.getByRole("tab", { name: "History" }).click();
    await runnerPage.getByRole("button", { name: /^Actions for run / }).first().click();
    await runnerPage.getByRole("menuitem", { name: "View logs" }).click();
    await expect(runnerPage.getByText(new RegExp(`^Run ${runId}$`))).toBeVisible();
    const rConsole = runnerPage.getByRole("region", { name: "Run log console" });
    await expect(rConsole).toBeVisible();
    await expect(rConsole.getByTestId("log-view-all")).toHaveCount(0);
    await expect(rConsole.getByTestId("log-view-output")).toHaveCount(0);
    await expect(rConsole).toContainText("Python Report");
    await expect(rConsole).toContainText("Bash Echo");
    await expect(rConsole).toContainText("Python Failing");
    await expect(rConsole).toContainText("E2E_USER_PRINT_OK_42");
    await expect(rConsole).toContainText("E2E_BASH_USER_OK");
    await expect(rConsole).not.toContainText("E2E_STDERR_SECRET_99");
    await expect(rConsole).not.toContainText("E2E_BASH_ERR_SECRET_88");
    await expect(rConsole).not.toContainText("E2E_TRACEBACK_SECRET_77");
    await expect(rConsole).not.toContainText("[USER]");
    await expect(
      rConsole.getByTestId("log-node-failed-notice-py_fail"),
    ).toContainText("Node failed. Contact the task editor or an administrator for technical details.");

    // UI check: /runs/{id}
    await runnerPage.goto(`/runs/${runId}?node=py_fail&attempt=${pyFailAttemptId}`);
    await expect(runnerPage.getByTestId("log-view-all")).toHaveCount(0);
    await expect(runnerPage.getByTestId("log-view-output")).toHaveCount(0);
    await expect(runnerPage.getByText("Node failed", { exact: true })).toBeVisible();
    await expect(runnerPage.locator("body")).not.toContainText("E2E_TRACEBACK_SECRET_77");
  } finally {
    await runnerCtx.close();
  }
});
