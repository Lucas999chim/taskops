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

async function waitForRunVersion(page: Page, runId: number, versionId: number) {
  await expect
    .poll(
      async () => {
        const body = (await json(await page.request.get(`/api/runs/${runId}`))) as {
          dag_version_id: number;
        };
        return body.dag_version_id;
      },
      { timeout: 30_000 },
    )
    .toBe(versionId);
}

async function waitForRunLogs(page: Page, runId: number) {
  await page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/api/runs/${runId}/logs`,
  );
}

test("15 atomic permissions, editable and resettable system role lifecycle, and zero-403 UI gating", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const dagName = `E2E RBAC ${suffix}`;
  const runnerUser = `e2e_rbac_runner_${suffix}`;
  const strictUser = `e2e_rbac_strict_${suffix}`;
  const userPass = "Pass12345!";

  // Seed a task with stdout + stderr/traceback so technical log visibility is
  // observable, plus a successful sibling node that publishes XCom output.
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
        id: "py_fail",
        display_name: "Python Fail",
        operator: "python",
        config: {
          code: "print('RBAC_USER_OUTPUT_OK')\nraise RuntimeError('RBAC_TECH_SECRET_999')",
        },
        position: { x: 260, y: 120 },
      },
      {
        id: "emit_xcom",
        display_name: "Emit XCom",
        operator: "bash",
        config: { command: "echo 'XCOM {\"marker\": \"RBAC_XCOM_OK\"}'" },
        pass_output_to_downstream: true,
        position: { x: 260, y: 280 },
      },
    ],
    edges: [
      { source: "start", target: "py_fail" },
      { source: "start", target: "emit_xcom" },
    ],
    variables: [],
  };
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition },
    }),
  );
  const triggered = await json(
    await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} }),
  );
  const runId = triggered.id as number;
  await waitForFailedRun(page, runId);
  const runDetail = (await json(await page.request.get(`/api/runs/${runId}`))) as {
    attempts: Array<{ id: number; node_id: string | null; status: string }>;
  };
  const pyFailAttemptId = runDetail.attempts.find((a) => a.node_id === "py_fail")?.id;
  expect(pyFailAttemptId).toBeTruthy();
  const emitAttempt = runDetail.attempts.find(
    (a) => a.node_id === "emit_xcom" && a.status === "success",
  );
  expect(emitAttempt, "sibling XCom node succeeds").toBeTruthy();

  // Versioned task for task.select_version: v1 is active, v2 is published but non-active.
  const versionDag = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E RBAC versions ${suffix}`, concurrency: 2 },
    }),
  );
  const versionDagId = versionDag.id as number;
  const versionDefinition = (output: string) => ({
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        position: { x: 40, y: 120 },
      },
      {
        id: "echo",
        display_name: "Echo version",
        operator: "bash",
        config: { command: `echo ${output}` },
        position: { x: 260, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "echo" }],
    variables: [],
  });
  const versionV1 = await json(
    await page.request.post(`/api/dags/${versionDagId}/versions`, {
      data: { definition: versionDefinition("version-active") },
    }),
  );
  const versionV2 = await json(
    await page.request.post(`/api/dags/${versionDagId}/versions`, {
      data: { definition: versionDefinition("version-non-active"), set_active: false },
    }),
  );
  expect(versionV1.is_active).toBe(true);
  expect(versionV2.is_active).toBe(false);

  // Two failed runs for task.mark_success: one is overridden while granted,
  // the second proves the permission is gone after reset.
  const markDag = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E RBAC mark-success ${suffix}`, concurrency: 2 },
    }),
  );
  const markDagId = markDag.id as number;
  await json(
    await page.request.post(`/api/dags/${markDagId}/versions`, {
      data: {
        definition: {
          nodes: [
            {
              id: "start",
              display_name: "Start",
              operator: "start",
              config: {},
              position: { x: 40, y: 120 },
            },
            {
              id: "fail",
              display_name: "Fail node",
              operator: "bash",
              config: { command: "exit 1" },
              position: { x: 260, y: 120 },
            },
          ],
          edges: [{ source: "start", target: "fail" }],
          variables: [],
        },
      },
    }),
  );
  const markRun1 = (
    await json(await page.request.post(`/api/dags/${markDagId}/trigger`, { data: {} }))
  ).id as number;
  const markRun2 = (
    await json(await page.request.post(`/api/dags/${markDagId}/trigger`, { data: {} }))
  ).id as number;
  await waitForFailedRun(page, markRun1);
  await waitForFailedRun(page, markRun2);

  // Create Runner user and a strict view-only custom role user (no artifacts, no xcom, no logs).
  await json(
    await page.request.post("/api/local-users", {
      data: { username: runnerUser, password: userPass, is_global_admin: false },
    }),
  );
  await json(
    await page.request.post("/api/local-users", {
      data: { username: strictUser, password: userPass, is_global_admin: false },
    }),
  );
  const strictRole = await json(
    await page.request.post("/api/roles", {
      data: { name: `StrictView-${suffix}`, permissions: ["task.view"] },
    }),
  );
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const runnerRole = roles.find((r) => r.name === "Runner");
  expect(runnerRole).toBeTruthy();
  // Ensure Runner starts at defaults in case a previous run exited mid-test.
  await json(await page.request.post(`/api/roles/${runnerRole!.id}/reset`));

  await json(
    await page.request.put(`/api/dags/${dagId}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: runnerUser,
            role_id: runnerRole!.id,
            effect: "allow",
          },
          {
            subject_type: "user",
            subject_id: strictUser,
            role_id: strictRole.id,
            effect: "allow",
          },
        ],
      },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${versionDagId}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: runnerUser,
            role_id: runnerRole!.id,
            effect: "allow",
          },
        ],
      },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${markDagId}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: runnerUser,
            role_id: runnerRole!.id,
            effect: "allow",
          },
        ],
      },
    }),
  );

  // 1. Admin -> Roles shows the Tasks and Runs permission tabs with no Delete on system roles.
  await page.goto("/admin");
  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Runs", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toContainText("(7)");
  await expect(page.getByRole("tab", { name: "Runs", exact: true })).toContainText("(8)");
  await expect(page.getByRole("checkbox", { name: "Run task" }).first()).toBeVisible();

  const runnerRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("button", { name: "Actions for Runner" }) });
  await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
  await expect(page.getByRole("menuitem", { name: "Save", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Delete", exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Reset", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(runnerRow.getByText("Customized", { exact: true })).toHaveCount(0);

  // Verify no horizontal overflow on Roles page (Light and Dark themes).
  for (const themeLabel of ["Light theme", "Dark theme"]) {
    await page.getByRole("button", { name: themeLabel }).click();
    const overflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth + 2;
    });
    expect(overflow, themeLabel).toBe(false);
  }
  await page.getByRole("button", { name: "Light theme" }).click();

  // 2. Global Admin grants view_dag, view_logs, view_xcom, mark_success and select_version to Runner and saves.
  await page.getByRole("tab", { name: "Tasks", exact: true }).click();
  const selectVersionCheckbox = runnerRow.getByRole("checkbox", { name: "Choose run version" });
  await expect(selectVersionCheckbox).toBeEnabled();
  await selectVersionCheckbox.check();

  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  const viewDagCheckbox = runnerRow.getByRole("checkbox", { name: "View run DAG" });
  await expect(viewDagCheckbox).toBeEnabled();
  await viewDagCheckbox.check();
  const viewNodeRunsCheckbox = runnerRow.getByRole("checkbox", { name: "View node runs" });
  await expect(viewNodeRunsCheckbox).toBeEnabled();
  await expect(viewNodeRunsCheckbox).not.toBeChecked();
  await viewNodeRunsCheckbox.check();
  const viewLogsCheckbox = runnerRow.getByRole("checkbox", { name: "View technical logs" });
  await expect(viewLogsCheckbox).toBeEnabled();
  await viewLogsCheckbox.check();
  await runnerRow.getByRole("checkbox", { name: "View XCom outputs" }).check();
  await runnerRow.getByRole("checkbox", { name: "Mark runs / nodes success" }).check();
  await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
  await page.getByTestId("role-save-Runner").click();
  await expect(runnerRow.getByText("Customized", { exact: true })).toBeVisible();

  // Reload to verify persistence.
  await page.reload();
  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(runnerRow.getByText("Customized", { exact: true })).toBeVisible();

  // 3. Runner logs in and immediately sees each dynamically granted capability:
  // technical logs, XCom output, Mark Run Success, and version selection.
  const runnerContext = await browser.newContext();
  const runnerPage = await runnerContext.newPage();
  try {
    await signIn(runnerPage, runnerUser, userPass);
    await runnerPage.goto(`/runs/${runId}?node=py_fail&attempt=${pyFailAttemptId}`);
    await expect(runnerPage.getByTestId("log-view-all")).toBeVisible();
    await expect(runnerPage.locator(".run-console__log")).toContainText("RBAC_TECH_SECRET_999");

    // task.view_xcom: XCom tab renders the node's published value.
    await runnerPage.locator('[data-testid="snapshot-node-emit_xcom"]').click();
    const xcomTab = runnerPage.getByRole("tab", { name: "XCom Output" });
    await expect(xcomTab).toBeVisible();
    await xcomTab.click();
    await expect(runnerPage.locator(".run-console__xcom")).toContainText("RBAC_XCOM_OK", {
      timeout: 20_000,
    });
    const runnerXcom = await json(
      await runnerPage.request.get(`/api/runs/${runId}/xcom`),
    );
    expect(JSON.stringify(runnerXcom)).toContain("RBAC_XCOM_OK");

    // task.mark_success: Runner overrides a failed run through the controlled modal.
    await runnerPage.goto(`/runs/${markRun1}`);
    await expect(runnerPage.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await runnerPage.getByRole("button", { name: "Mark Run Success" }).click();
    const markDialog = runnerPage.getByRole("dialog");
    await expect(markDialog).toContainText("Mark Entire Run as Succeeded?");
    await markDialog.getByRole("button", { name: "Mark Run Succeeded" }).click();
    await expect(runnerPage.getByText("Run status updated to Succeeded.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(runnerPage.getByTestId("run-status")).toHaveAttribute("data-status", "success");
    expect((await json(await page.request.get(`/api/runs/${markRun1}`))).status).toBe("success");

    // task.select_version: Runner picks non-active v2 and triggers that exact version.
    await runnerPage.goto(`/tasks/${versionDagId}`);
    await expect(runnerPage.getByRole("heading", { name: `E2E RBAC versions ${suffix}` })).toBeVisible({
      timeout: 20_000,
    });
    const versionSelect = runnerPage.getByRole("combobox", { name: "Version", exact: true });
    await expect(versionSelect).toBeVisible();
    await expect(runnerPage.getByTestId("active-version-badge")).toHaveCount(0);
    await versionSelect.click();
    await expect(runnerPage.getByRole("option", { name: "v1 (Active)", exact: true })).toBeVisible();
    await runnerPage.getByRole("option", { name: "v2", exact: true }).click();
    await expect(versionSelect).toContainText("v2");
    await runnerPage.getByRole("button", { name: "Run task" }).click();
    await expect(runnerPage.getByText(/^Run \d+$/).first()).toBeVisible({ timeout: 20_000 });
    const selectedRunLabel =
      (await runnerPage.getByText(/^Run \d+$/).first().textContent()) ?? "";
    const selectedRunId = Number.parseInt(selectedRunLabel.replace("Run ", ""), 10);
    expect(selectedRunId).toBeGreaterThan(0);
    await waitForRunVersion(page, selectedRunId, versionV2.id as number);
  } finally {
    await runnerContext.close();
  }

  // 4. Global Admin resets Runner via the row actions menu and controlled confirmation modal.
  await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
  await page.getByTestId("role-reset-Runner").click();
  const resetDialog = page.getByRole("dialog");
  await expect(
    resetDialog.getByRole("heading", { name: "Reset Runner to default permissions?" }),
  ).toBeVisible();
  await resetDialog.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(resetDialog).toBeHidden();
  await expect(runnerRow.getByText("Customized", { exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  await expect(
    runnerRow.getByRole("checkbox", { name: "View node runs" }),
  ).not.toBeChecked();

  // Verify role_reset audit entry was recorded.
  const resetAudits = (await json(
    await page.request.get("/api/audits?action=role_reset&limit=50"),
  )) as { items: Array<{ resource_id: string }> };
  expect(resetAudits.items.some((item) => item.resource_id === String(runnerRole!.id))).toBe(true);

  // 5. Runner is immediately isolated again after Reset: logs, XCom, Mark
  // Success and non-active version selection are all removed end to end.
  const runnerAfterContext = await browser.newContext();
  const runnerAfterPage = await runnerAfterContext.newPage();
  try {
    await signIn(runnerAfterPage, runnerUser, userPass);
    await runnerAfterPage.goto(`/runs/${runId}?node=py_fail&attempt=${pyFailAttemptId}`);
    await expect(runnerAfterPage.getByTestId("log-view-all")).toHaveCount(0);
    await expect(runnerAfterPage.locator(".run-detail-canvas")).toHaveCount(0);
    await expect(runnerAfterPage.getByRole("button", { name: "Retry from node" })).toHaveCount(0);
    const resetConsole = runnerAfterPage.getByRole("region", { name: "Run log console" });
    await expect(resetConsole).toContainText("RBAC_USER_OUTPUT_OK");
    await expect(resetConsole).not.toContainText("RBAC_TECH_SECRET_999");

    const xcomDeniedLogs = waitForRunLogs(runnerAfterPage, runId);
    await runnerAfterPage.goto(`/runs/${runId}?console=xcom`);
    await xcomDeniedLogs;
    await expect(runnerAfterPage.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();
    await expect(runnerAfterPage.getByRole("tab", { name: "XCom Output" })).toHaveCount(0);
    await expect(runnerAfterPage.locator("body")).not.toContainText("RBAC_XCOM_OK");
    expect((await runnerAfterPage.request.get(`/api/runs/${runId}/xcom`)).status()).toBe(403);

    await runnerAfterPage.goto(`/runs/${markRun2}`);
    await expect(runnerAfterPage.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await expect(runnerAfterPage.getByRole("button", { name: "Mark Run Success" })).toHaveCount(0);
    await expect(runnerAfterPage.locator(".react-flow__node")).toHaveCount(0);
    await expect(runnerAfterPage.getByRole("button", { name: "Mark Success" })).toHaveCount(0);
    expect(
      (await runnerAfterPage.request.post(`/api/runs/${markRun2}/mark-success`)).status(),
    ).toBe(403);

    await runnerAfterPage.goto(`/tasks/${versionDagId}`);
    await expect(runnerAfterPage.getByTestId("active-version-badge")).toContainText(
      "Active version · v1",
    );
    await expect(
      runnerAfterPage.getByRole("combobox", { name: "Version", exact: true }),
    ).toHaveCount(0);
    await runnerAfterPage.getByRole("button", { name: "Run task" }).click();
    await expect(runnerAfterPage.getByText(/^Run \d+$/).first()).toBeVisible({ timeout: 20_000 });
    const lockedRunLabel =
      (await runnerAfterPage.getByText(/^Run \d+$/).first().textContent()) ?? "";
    const lockedRunId = Number.parseInt(lockedRunLabel.replace("Run ", ""), 10);
    expect(lockedRunId).toBeGreaterThan(0);
    await waitForRunVersion(page, lockedRunId, versionV1.id as number);
    const deniedVersion = await runnerAfterPage.request.post(
      `/api/dags/${versionDagId}/trigger`,
      { data: { dag_version_id: versionV2.id } },
    );
    expect(deniedVersion.status()).toBe(403);
    expect((await deniedVersion.json()).detail).toBe(
      "Only admins and editors can run a non-active version.",
    );
  } finally {
    await runnerAfterContext.close();
  }

  // 6. Strict view-only user sees NO XCom / Artifacts tabs and generates ZERO 403 responses.
  const strictContext = await browser.newContext();
  const strictPage = await strictContext.newPage();
  const forbiddenResponses: string[] = [];
  strictPage.on("response", (response) => {
    if (response.status() === 403) {
      forbiddenResponses.push(`${response.request().method()} ${response.url()}`);
    }
  });
  try {
    await signIn(strictPage, strictUser, userPass);
    const xcomFallbackLogs = waitForRunLogs(strictPage, runId);
    await strictPage.goto(`/runs/${runId}?console=xcom`);
    await xcomFallbackLogs;
    await expect(strictPage.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();
    await expect(strictPage.getByRole("tab", { name: "XCom Output" })).toHaveCount(0);
    await expect(strictPage.getByRole("tab", { name: "Artifacts" })).toHaveCount(0);
    const artifactsFallbackLogs = waitForRunLogs(strictPage, runId);
    await strictPage.goto(`/runs/${runId}?console=artifacts`);
    await artifactsFallbackLogs;
    await expect(strictPage.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();
    await expect(strictPage.getByRole("tab", { name: "XCom Output" })).toHaveCount(0);
    await expect(strictPage.getByRole("tab", { name: "Artifacts" })).toHaveCount(0);
    expect(forbiddenResponses).toEqual([]);
  } finally {
    await strictContext.close();
  }

  // Cleanup custom role & users best-effort.
  await page.request.put(`/api/dags/${dagId}/acls`, { data: { entries: [] } });
  await page.request.delete(`/api/roles/${strictRole.id}`);
});
