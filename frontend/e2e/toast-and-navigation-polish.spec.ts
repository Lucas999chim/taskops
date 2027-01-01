import { expect, test, type Page } from "@playwright/test";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";
const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function login(page: Page) {
  await page.goto(`${BASE}/login`);
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 });
}

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

async function expectElementNotCoveredByToast(
  page: Page,
  locator: ReturnType<Page["locator"]>,
  label: string,
) {
  const hit = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      selfOrInside: topEl !== null && (topEl === el || el.contains(topEl)),
      insideToast: topEl?.closest("[data-toast-container]") !== null,
      hitTag: topEl?.tagName ?? null,
    };
  });
  expect(hit.insideToast, `${label} must not be covered by toast`).toBe(false);
  expect(hit.selfOrInside, `${label} center hit ${hit.hitTag} instead of button`).toBe(true);
}

test("toast placement, maintenance toggle, disabled Run tooltip, admin/dashboard/nav polish, and log console", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  let folderId: number | null = null;
  let clientId: number | null = null;
  let taskId: number | null = null;
  let taskBId: number | null = null;
  let origWorkspaceName: string | undefined;
  let origWorkspaceTagline: string | undefined;

  try {
    // 1. Toast container clears Connections drawer header, Cancel, and Create in Light & Dark at 1280x720.
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${BASE}/connections`);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((mode) => {
        document.documentElement.classList.toggle("dark", mode === "dark");
      }, theme);
      await page.getByTestId("new-connection-trigger").click();
      await page.getByRole("menuitem", { name: "Data source" }).click();
      const drawer = page.getByRole("dialog");
      await expect(drawer).toBeVisible();
      const headerBox = await drawer.getByRole("heading").boundingBox();
      const cancelBtn = drawer.getByRole("button", { name: "Cancel" });
      const createBtn = drawer.getByRole("button", { name: "Create" });
      const cancelBox = await cancelBtn.boundingBox();
      const createBox = await createBtn.boundingBox();
      expect(headerBox).not.toBeNull();
      expect(cancelBox).not.toBeNull();
      expect(createBox).not.toBeNull();

      await createBtn.click();
      const toastContainer = page.locator("[data-toast-container]");
      await expect(toastContainer.locator('[role="status"]').first()).toContainText("Enter a name");
      const toastBox = await toastContainer.boundingBox();
      expect(toastBox).not.toBeNull();
      expect(boxesOverlap(toastBox!, headerBox!), `${theme}: toast overlaps Drawer heading`).toBe(false);
      expect(boxesOverlap(toastBox!, cancelBox!), `${theme}: toast overlaps Drawer Cancel`).toBe(false);
      expect(boxesOverlap(toastBox!, createBox!), `${theme}: toast overlaps Drawer Create`).toBe(false);
      await expectElementNotCoveredByToast(page, cancelBtn, `${theme} Drawer Cancel`);
      await expectElementNotCoveredByToast(page, createBtn, `${theme} Drawer Create`);

      await cancelBtn.click();
      await expect(drawer).toBeHidden();
      // Dismiss toast before the next theme pass so state starts clean.
      const dismissBtn = toastContainer.getByRole("button", { name: "Dismiss" });
      while ((await dismissBtn.count()) > 0) await dismissBtn.first().click();
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await page.setViewportSize({ width: 1280, height: 800 });

    // 2. Dashboard System Health 5-card grid: Oracle driver spans both columns evenly.
    await page.goto(`${BASE}/`);
    const health = page.getByTestId("system-health");
    await expect(health).toBeVisible({ timeout: 15_000 });
    const oracleRow = health.locator("dl > div").last();
    const dlBox = await health.locator("dl").boundingBox();
    const oracleBox = await oracleRow.boundingBox();
    if (dlBox && oracleBox && (await oracleRow.textContent())?.includes("Oracle driver")) {
      expect(oracleBox.width).toBeGreaterThan(dlBox.width * 0.8);
    }

    // 3. Admin Folders ACL Modal at 680px: Add entry row stays on a single line.
    const folderResp = await page.request.post(`${BASE}/api/folders`, {
      data: { name: `E2E toast folder ${stamp}` },
    });
    expect(folderResp.ok()).toBeTruthy();
    folderId = ((await folderResp.json()) as { id: number }).id;

    await page.goto(`${BASE}/admin?tab=folders`);
    await page.getByLabel("Search folders").fill(`E2E toast folder ${stamp}`);
    const folderRow = page.locator("tr", { hasText: `E2E toast folder ${stamp}` });
    await expect(folderRow).toBeVisible({ timeout: 15_000 });
    await folderRow.getByRole("button", { name: `Actions for E2E toast folder ${stamp}` }).click();
    const aclLoaded = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === `/api/folders/${folderId}/acls` &&
        response.ok(),
    );
    await page.getByRole("menuitem", { name: "Access", exact: true }).click();
    const aclDialog = page.getByRole("dialog");
    await expect(aclDialog).toBeVisible();
    // The dialog loads ACL entries on open. Wait for that response and the
    // settled empty state so the recentered dialog does not shift between the
    // two bounding-box reads below.
    await aclLoaded;
    await expect(aclDialog.getByText("No folder entries. Default deny.")).toBeVisible();
    const addEntryBtn = aclDialog.getByRole("button", { name: "Add entry" });
    const userSelect = aclDialog.getByRole("combobox", { name: "ACL username" });
    const btnBox = await addEntryBtn.boundingBox();
    const selectBox = await userSelect.boundingBox();
    expect(btnBox).not.toBeNull();
    expect(selectBox).not.toBeNull();
    expect(Math.abs(btnBox!.y + btnBox!.height / 2 - (selectBox!.y + selectBox!.height / 2))).toBeLessThan(8);
    await aclDialog.getByRole("button", { name: "Cancel" }).click();

    // 4. API Clients: rotate-secret toast copy + Asia/Macau timestamps in Manage secrets.
    const clientName = `e2e-toast-client-${stamp}`;
    const clientResp = await page.request.post(`${BASE}/api/service-accounts`, {
      data: { name: clientName, dag_ids: [] },
    });
    expect(clientResp.ok()).toBeTruthy();
    clientId = ((await clientResp.json()) as { id: number }).id;

    await page.goto(`${BASE}/admin?tab=api`);
    await page.getByLabel("Search service accounts").fill(clientName);
    const clientRow = page.locator("tr", { hasText: clientName });
    await expect(clientRow).toBeVisible({ timeout: 15_000 });
    await clientRow.getByRole("button", { name: `Actions for ${clientName}` }).click();
    await page.getByRole("menuitem", { name: "Add secret", exact: true }).click();
    await expect(page.locator("[data-toast-container]")).toContainText(
      "Secret rotated. Copy it before closing the dialog.",
    );
    await page.getByRole("dialog").getByRole("button", { name: "I saved it" }).click();
    await clientRow.getByRole("button", { name: `Actions for ${clientName}` }).click();
    await page.getByRole("menuitem", { name: "Manage secrets", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Asia/Macau");
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();

    // 5. /admin?tab=users -> tab switch to API Docs -> /api-docs keeps query + custom workspace title.
    const envResp = await page.request.get(`${BASE}/api/system/env`);
    expect(envResp.ok()).toBeTruthy();
    const envBody = (await envResp.json()) as {
      workspace_name?: string;
      workspace_tagline?: string;
    };
    origWorkspaceName = envBody.workspace_name;
    origWorkspaceTagline = envBody.workspace_tagline;
    const customName = `Toast Ops ${stamp}`;
    const appResp = await page.request.patch(`${BASE}/api/admin/settings/appearance`, {
      data: {
        workspace_name: customName,
        workspace_tagline: origWorkspaceTagline ?? "",
      },
    });
    expect(appResp.ok()).toBeTruthy();

    await page.goto(`${BASE}/admin?tab=users`);
    await page.getByRole("tab", { name: "API Docs" }).click();
    await expect(page).toHaveURL(/\/admin\?tab=api-docs$/);
    await page.goto(`${BASE}/api-docs`);
    await expect.poll(() => page.title()).toContain(customName);
    await expect(page.getByRole("link", { name: "Back to TaskOps" })).toHaveAttribute(
      "href",
      "/admin?tab=api-docs",
    );

    // 6. Scheduler maintenance: toast copy & direct toggle of Also block manual triggers while paused.
    await page.goto(`${BASE}/admin?tab=health`);
    const card = page.getByTestId("scheduler-maintenance-card");
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Pause scheduled runs" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Pause scheduled runs" }).click();
    await expect(page.locator("[data-toast-container]")).toContainText("Scheduled runs paused");
    await expect(card.getByTestId("scheduler-maintenance-status")).toHaveText("Paused");

    const blockCheckbox = card.locator('input[aria-label="Also block manual triggers"]');
    await expect(blockCheckbox).toBeVisible();
    await expect(blockCheckbox).not.toBeChecked();
    await blockCheckbox.click();
    await expect(blockCheckbox).toBeChecked();
    await expect(card.getByTestId("scheduler-maintenance-details")).toContainText(
      "Manual triggers: Blocked",
    );

    // Create two tasks to test disabled Run tooltip + design-lock goBack dedupe.
    const tAResp = await page.request.post(`${BASE}/api/dags`, {
      data: { name: `E2E toast task A ${stamp}`, concurrency: 1 },
    });
    expect(tAResp.ok()).toBeTruthy();
    taskId = ((await tAResp.json()) as { id: number }).id;
    await page.request.post(`${BASE}/api/dags/${taskId}/versions`, {
      data: {
        definition: {
          nodes: [
            { id: "start", display_name: "Start", operator: "start", config: {}, position: { x: 40, y: 120 } },
            { id: "fail_step", display_name: "Fail Step", operator: "bash", config: { command: "echo RAW_ERR_999 >&2; exit 1" }, position: { x: 300, y: 120 } },
          ],
          edges: [{ source: "start", target: "fail_step" }],
          variables: [],
        },
      },
    });
    const tBResp = await page.request.post(`${BASE}/api/dags`, {
      data: { name: `E2E toast task B ${stamp}`, concurrency: 1 },
    });
    expect(tBResp.ok()).toBeTruthy();
    taskBId = ((await tBResp.json()) as { id: number }).id;

    // Hover disabled Run task wrapper shows tooltip in maintenance mode.
    await page.goto(`${BASE}/tasks/${taskId}`);
    const runBtn = page.getByRole("button", { name: "Run task" });
    await expect(runBtn).toBeDisabled({ timeout: 15_000 });
    await runBtn.locator("..").hover();
    await expect(
      page.getByRole("tooltip"),
    ).toContainText("Maintenance mode is active: manual triggers are temporarily disabled.");

    // Unblock manual triggers directly while paused and trigger a failing run.
    await page.goto(`${BASE}/admin?tab=health`);
    await card.locator('input[aria-label="Also block manual triggers"]').click();
    await expect(card.getByTestId("scheduler-maintenance-details")).toContainText(
      "Manual triggers: Allowed",
    );

    const trigResp = await page.request.post(`${BASE}/api/dags/${taskId}/trigger`, { data: {} });
    expect(trigResp.status()).toBe(201);
    const runId = ((await trigResp.json()) as { id: number }).id;

    // Wait for run to fail, then verify Admin Output only hides raw header error.
    await expect
      .poll(
        async () => {
          const r = await page.request.get(`${BASE}/api/runs/${runId}`);
          return ((await r.json()) as { status: string }).status;
        },
        { timeout: 30_000 },
      )
      .toBe("failed");

    await page.goto(`${BASE}/tasks/${taskId}`);
    await page.getByRole("tab", { name: "History" }).click();
    await page.getByRole("button", { name: /^Actions for run / }).first().click();
    await page.getByRole("menuitem", { name: "View logs" }).click();
    const consoleRegion = page.getByRole("region", { name: "Run log console" });
    await expect(consoleRegion).toBeVisible();
    await consoleRegion.getByTestId("log-view-output").click();
    await expect(consoleRegion.getByTestId("log-node-failed-notice-fail_step")).toContainText(
      "Node failed. Switch to All logs to view technical details.",
    );
    await expect(consoleRegion.getByTestId("log-node-fail_step").locator("> button")).not.toContainText(
      "RAW_ERR_999",
    );

    // 7. Design tab goBack to cached Task B issues only ONE DELETE /design-lock (for Task A).
    const lockDeletes: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "DELETE" && req.url().includes("/design-lock")) {
        lockDeletes.push(new URL(req.url()).pathname);
      }
    });
    // Warm Task B into cache first.
    await page.goto(`${BASE}/tasks/${taskBId}`);
    await expect(page.getByRole("heading", { name: `E2E toast task B ${stamp}` })).toBeVisible({
      timeout: 15_000,
    });
    // Navigate in-app to Task A Design tab so Task B stays in queryCache.
    await page.getByRole("link", { name: `E2E toast task A ${stamp}`, exact: true }).click();
    await page.getByRole("tab", { name: "Design" }).click();
    await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({ timeout: 25_000 });

    // Design Studio 3-toast stack clearance at 1280x720 (Light & Dark).
    await page.setViewportSize({ width: 1280, height: 720 });
    const designTab = page.getByRole("tab", { name: "Design" });
    const versionDropdown = page.getByRole("combobox", { name: "Version" });
    const saveDraftBtn = page.getByRole("button", { name: "Save draft" });
    const publishBtn = page.getByRole("button", { name: "Publish version" });
    const inspector = page.locator("#design-inspector");
    const fitViewBtn = page.getByRole("button", { name: "Fit view" });
    const autoLayoutBtn = page.getByRole("button", { name: "Auto-layout" });
    const toastStack = page.locator("[data-toast-container]");
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((mode) => {
        document.documentElement.classList.toggle("dark", mode === "dark");
      }, theme);
      for (let i = 0; i < 3; i += 1) {
        await expect(saveDraftBtn).toBeEnabled();
        await saveDraftBtn.click();
      }
      await expect(toastStack.locator('[role="status"]')).toHaveCount(3);
      const stackBox = await toastStack.boundingBox();
      expect(stackBox, `${theme}: toast stack box missing`).not.toBeNull();
      for (const [label, target] of [
        ["Design tab", designTab],
        ["Version dropdown", versionDropdown],
        ["Save draft", saveDraftBtn],
        ["Publish version", publishBtn],
        ["#design-inspector", inspector],
        ["Fit view", fitViewBtn],
        ["Auto-layout", autoLayoutBtn],
      ] as const) {
        const targetBox = await target.boundingBox();
        expect(targetBox, `${theme}: ${label} box missing`).not.toBeNull();
        expect(
          boxesOverlap(stackBox!, targetBox!),
          `${theme}: 3-toast stack must not overlap ${label}`,
        ).toBe(false);
      }
      const dismissBtn = toastStack.getByRole("button", { name: "Dismiss" });
      while ((await dismissBtn.count()) > 0) await dismissBtn.first().click();
      await expect(toastStack.locator('[role="status"]')).toHaveCount(0);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await page.setViewportSize({ width: 1280, height: 800 });

    lockDeletes.length = 0;

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/tasks/${taskBId}$`));
    await expect(page.getByRole("heading", { name: `E2E toast task B ${stamp}` })).toBeVisible({
      timeout: 15_000,
    });
    await page.waitForTimeout(800);
    expect(lockDeletes.filter((p) => p.includes(`/dags/${taskBId}/design-lock`))).toEqual([]);
    expect(lockDeletes.filter((p) => p.includes(`/dags/${taskId}/design-lock`)).length).toBe(1);
  } finally {
    await page.request
      .put(`${BASE}/api/admin/settings/scheduler`, {
        data: { paused: false, skip_missed_on_resume: true },
      })
      .catch(() => undefined);
    if (origWorkspaceName !== undefined) {
      await page.request
        .patch(`${BASE}/api/admin/settings/appearance`, {
          data: {
            workspace_name: origWorkspaceName,
            workspace_tagline: origWorkspaceTagline ?? "",
          },
        })
        .catch(() => undefined);
    }
    if (taskId !== null) await page.request.delete(`${BASE}/api/dags/${taskId}`).catch(() => undefined);
    if (taskBId !== null) await page.request.delete(`${BASE}/api/dags/${taskBId}`).catch(() => undefined);
    if (folderId !== null) await page.request.delete(`${BASE}/api/folders/${folderId}`).catch(() => undefined);
    if (clientId !== null) await page.request.delete(`${BASE}/api/service-accounts/${clientId}`).catch(() => undefined);
  }
});
