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

test("W10-PR1: 13 atomic permissions, editable & resettable system role lifecycle, and zero-403 UI gating", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const dagName = `E2E W10-PR1 RBAC ${suffix}`;
  const runnerUser = `e2e_w10_runner_${suffix}`;
  const strictUser = `e2e_w10_strict_${suffix}`;
  const userPass = "Pass12345!";

  // Seed a task with stdout + stderr/traceback so technical log visibility is observable.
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
          code: "print('W10_USER_OUTPUT_OK')\nraise RuntimeError('W10_TECH_SECRET_999')",
        },
        position: { x: 260, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "py_fail" }],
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
    attempts: Array<{ id: number; node_id: string | null }>;
  };
  const pyFailAttemptId = runDetail.attempts.find((a) => a.node_id === "py_fail")?.id;
  expect(pyFailAttemptId).toBeTruthy();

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

  // 1. Admin -> Roles shows the Tasks and Runs permission tabs with no Delete on system roles.
  await page.goto("/admin");
  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Runs", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Tasks", exact: true })).toContainText("(7)");
  await expect(page.getByRole("tab", { name: "Runs", exact: true })).toContainText("(6)");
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

  // 2. Global Admin checks "View technical logs" on Runner and saves.
  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  const viewLogsCheckbox = runnerRow.getByRole("checkbox", { name: "View technical logs" });
  await expect(viewLogsCheckbox).toBeEnabled();
  await viewLogsCheckbox.check();
  await runnerRow.getByRole("button", { name: "Actions for Runner" }).click();
  await page.getByTestId("role-save-Runner").click();
  await expect(runnerRow.getByText("Customized", { exact: true })).toBeVisible();

  // Reload to verify persistence.
  await page.reload();
  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(runnerRow.getByText("Customized", { exact: true })).toBeVisible();

  // 3. Runner logs in and immediately sees technical logs toggle & secret traceback.
  const runnerContext = await browser.newContext();
  const runnerPage = await runnerContext.newPage();
  try {
    await signIn(runnerPage, runnerUser, userPass);
    await runnerPage.goto(`/runs/${runId}?node=py_fail&attempt=${pyFailAttemptId}`);
    await expect(runnerPage.getByTestId("log-view-all")).toBeVisible();
    await expect(runnerPage.locator(".run-console__log")).toContainText("W10_TECH_SECRET_999");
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

  // Verify role_reset audit entry was recorded.
  const resetAudits = (await json(
    await page.request.get("/api/audits?action=role_reset&limit=50"),
  )) as { items: Array<{ resource_id: string }> };
  expect(resetAudits.items.some((item) => item.resource_id === String(runnerRole!.id))).toBe(true);

  // 5. Runner is immediately isolated again after Reset.
  const runnerAfterContext = await browser.newContext();
  const runnerAfterPage = await runnerAfterContext.newPage();
  try {
    await signIn(runnerAfterPage, runnerUser, userPass);
    await runnerAfterPage.goto(`/runs/${runId}?node=py_fail&attempt=${pyFailAttemptId}`);
    await expect(runnerAfterPage.getByTestId("log-view-all")).toHaveCount(0);
    await expect(runnerAfterPage.locator(".run-console__log")).toContainText("W10_USER_OUTPUT_OK");
    await expect(runnerAfterPage.locator(".run-console__log")).not.toContainText("W10_TECH_SECRET_999");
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
    await strictPage.goto(`/runs/${runId}?console=xcom`);
    await expect(strictPage.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();
    await expect(strictPage.getByRole("tab", { name: "XCom Output" })).toHaveCount(0);
    await expect(strictPage.getByRole("tab", { name: "Artifacts" })).toHaveCount(0);
    await strictPage.goto(`/runs/${runId}?console=artifacts`);
    await expect(strictPage.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();
    await strictPage.waitForTimeout(800);
    expect(forbiddenResponses).toEqual([]);
  } finally {
    await strictContext.close();
  }

  // Cleanup custom role & users best-effort.
  await page.request.put(`/api/dags/${dagId}/acls`, { data: { entries: [] } });
  await page.request.delete(`/api/roles/${strictRole.id}`);
});
