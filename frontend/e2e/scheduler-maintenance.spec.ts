import {
  expect,
  request as playwrightRequest,
  test,
  type APIResponse,
  type Page,
} from "@playwright/test";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";
const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const REASON = "Scheduled DB upgrade";

async function ok(response: APIResponse): Promise<APIResponse> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response;
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("admin pauses and resumes schedules while signed-in users see the maintenance banner", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const api = await playwrightRequest.newContext({ baseURL: BASE_URL });
  const adminLogin = await ok(
    await api.post("/api/auth/login", {
      data: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
    }),
  );
  const adminHeaders = {
    Authorization: `Bearer ${(await adminLogin.json()).token as string}`,
  };
  // Always start from Active, even if an earlier run stopped mid-pause.
  await ok(
    await api.put("/api/admin/settings/scheduler", {
      headers: adminHeaders,
      data: { paused: false, skip_missed_on_resume: true },
    }),
  );

  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
    await expect(page.getByTestId("scheduler-paused-banner")).toHaveCount(0);

    await page.goto("/admin?tab=health");
    const card = page.getByTestId("scheduler-maintenance-card");
    await expect(card).toBeVisible();
    await expect(card.getByTestId("scheduler-maintenance-status")).toHaveText("Active");

    // Pausing goes through a confirmation dialog and does not call the API
    // before the admin confirms.
    await page.getByLabel("Maintenance reason").fill(REASON);
    await page.getByRole("button", { name: "Pause scheduled runs" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Pause scheduled runs?");
    await expect(dialog).toContainText(REASON);
    const beforeConfirm = await ok(
      await api.get("/api/admin/settings/scheduler", { headers: adminHeaders }),
    );
    expect((await beforeConfirm.json()).paused).toBe(false);
    await dialog.getByRole("button", { name: "Pause scheduled runs" }).click();

    await expect(card.getByTestId("scheduler-maintenance-status")).toHaveText("Paused");
    const details = card.getByTestId("scheduler-maintenance-details");
    await expect(details).toContainText("Manual triggers: Allowed");
    await expect(details).toContainText(REASON);
    await expect(details).toContainText("Paused by:");
    await expect(details).toContainText(
      /Paused at: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} Asia\/Macau/,
    );

    // The shell banner appears immediately for the admin without a reload.
    const banner = page.getByTestId("scheduler-paused-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Scheduled runs paused for maintenance");
    await expect(banner).toContainText(REASON);

    const geometry = await page.evaluate(() => {
      const rect = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
      };
      return {
        header: rect("header"),
        strip: rect('[data-testid="scheduler-paused-banner"]'),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    expect(geometry.header).not.toBeNull();
    expect(geometry.strip).not.toBeNull();
    if (geometry.header && geometry.strip) {
      expect(geometry.header.bottom).toBeCloseTo(52, 1);
      expect(geometry.strip.top).toBeGreaterThanOrEqual(geometry.header.bottom - 0.5);
      expect(geometry.strip.bottom).toBeLessThanOrEqual(720);
      expect(geometry.strip.left).toBeGreaterThanOrEqual(0);
      expect(geometry.strip.right).toBeLessThanOrEqual(1280);
    }
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);

    // Scheduled task lists show a Paused indicator while maintenance is on.
    const scheduledTask = (await (
      await ok(
        await api.post("/api/dags", {
          headers: adminHeaders,
          data: { name: `E2E Maint Paused ${Date.now()}`, concurrency: 1 },
        }),
      )
    ).json()) as { id: number; name: string };
    await ok(
      await api.post(`/api/dags/${scheduledTask.id}/versions`, {
        headers: adminHeaders,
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
                id: "work",
                display_name: "Work",
                operator: "bash",
                config: { command: "echo maintenance" },
                position: { x: 320, y: 120 },
              },
            ],
            edges: [{ source: "start", target: "work" }],
            variables: [],
          },
        },
      }),
    );
    await ok(
      await api.put(`/api/dags/${scheduledTask.id}/schedule`, {
        headers: adminHeaders,
        data: { enabled: true, cron: "0 0 1 1 *", timezone: "UTC", catch_up: false },
      }),
    );

    await page.goto(`/tasks/${scheduledTask.id}`);
    const taskLink = page.getByRole("link", { name: scheduledTask.name }).first();
    await expect(taskLink).toBeVisible({ timeout: 20_000 });
    await expect(taskLink.getByTestId("task-explorer-paused")).toHaveText("Paused");
    await expect(page.getByTestId("task-header-paused")).toHaveText("Paused", {
      timeout: 20_000,
    });

    await page.goto("/");
    await page.getByLabel("Search tasks").fill(scheduledTask.name);
    const dashboardTask = page
      .getByTestId("dashboard-task")
      .filter({ hasText: scheduledTask.name });
    await expect(dashboardTask).toBeVisible({ timeout: 15_000 });
    await expect(dashboardTask.getByTestId("dashboard-task-paused")).toHaveText("Paused");

    await page.goto("/admin?tab=health");
    await expect(page.getByTestId("scheduler-maintenance-card")).toBeVisible();

    const state = await (
      await ok(await api.get("/api/admin/settings/scheduler", { headers: adminHeaders }))
    ).json();
    expect(state).toEqual({
      paused: true,
      reason: REASON,
      paused_by: expect.any(String),
      paused_at: expect.any(String),
      block_manual_triggers: false,
    });
    const adminMe = await (
      await ok(await api.get("/api/auth/me", { headers: adminHeaders }))
    ).json();
    expect(adminMe.scheduler_paused).toEqual({
      paused: true,
      reason: REASON,
      paused_at: state.paused_at,
      block_manual_triggers: false,
    });

    // Manual trigger still succeeds when block_manual_triggers is false.
    const allowedTrigger = await api.post(`/api/dags/${scheduledTask.id}/trigger`, {
      headers: adminHeaders,
      data: {},
    });
    expect(allowedTrigger.status()).toBe(201);

    // Enabling block_manual_triggers blocks manual triggers with 503 and updates the banner.
    await ok(
      await api.put("/api/admin/settings/scheduler", {
        headers: adminHeaders,
        data: { paused: true, reason: REASON, block_manual_triggers: true },
      }),
    );
    const blockedTrigger = await api.post(`/api/dags/${scheduledTask.id}/trigger`, {
      headers: adminHeaders,
      data: {},
    });
    expect(blockedTrigger.status()).toBe(503);
    await page.reload();
    await expect(page.getByTestId("scheduler-paused-banner")).toContainText(
      "Scheduled runs paused · Manual triggers blocked",
    );
    await page.goto(`/tasks/${scheduledTask.id}`);
    const runButton = page.getByRole("button", { name: "Run task" });
    await expect(runButton).toBeDisabled();
    await runButton.locator("..").hover();
    await expect(page.getByRole("tooltip")).toContainText(
      "Maintenance mode is active: manual triggers are temporarily disabled.",
    );

    // Return to allowed manual triggers for the rest of the assertions.
    await ok(
      await api.put("/api/admin/settings/scheduler", {
        headers: adminHeaders,
        data: { paused: true, reason: REASON, block_manual_triggers: false },
      }),
    );
    await page.goto("/admin?tab=health");

    // A non-admin signed-in user sees the same banner, but cannot resume.
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const viewer = `e2e-maint-${suffix}`;
    await ok(
      await api.post("/api/local-users", {
        headers: adminHeaders,
        data: { username: viewer, password: "secret123", is_global_admin: false },
      }),
    );
    const viewerContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    // A separate API context keeps the admin cookie jar untouched while the
    // viewer session is created and used.
    const viewerApi = await playwrightRequest.newContext({ baseURL: BASE_URL });
    try {
      const viewerPage = await viewerContext.newPage();
      await signIn(viewerPage, viewer, "secret123");
      const viewerBanner = viewerPage.getByTestId("scheduler-paused-banner");
      await expect(viewerBanner).toBeVisible();
      await expect(viewerBanner).toContainText("Scheduled runs paused for maintenance");
      await expect(viewerBanner).toContainText(REASON);

      await ok(
        await viewerApi.post("/api/auth/login", {
          data: { username: viewer, password: "secret123" },
        }),
      );
      const denied = await viewerApi.put("/api/admin/settings/scheduler", {
        data: { paused: false },
      });
      expect(denied.status()).toBe(403);
      const stillPaused = await (
        await ok(await api.get("/api/admin/settings/scheduler", { headers: adminHeaders }))
      ).json();
      expect(stillPaused.paused).toBe(true);
    } finally {
      await viewerApi.dispose();
      await viewerContext.close();
    }

    // Resume with the skip-missed checkbox checked by default.
    const skip = card.getByRole("checkbox", { name: "Skip missed schedules on resume" });
    await expect(skip).toBeChecked();
    await page.getByRole("button", { name: "Resume schedules" }).click();
    await expect(card.getByTestId("scheduler-maintenance-status")).toHaveText("Active");
    await expect(page.getByTestId("scheduler-paused-banner")).toHaveCount(0);
    const resumed = await (
      await ok(await api.get("/api/admin/settings/scheduler", { headers: adminHeaders }))
    ).json();
    expect(resumed).toEqual({
      paused: false,
      reason: "",
      paused_by: null,
      paused_at: null,
      block_manual_triggers: false,
    });

    const audits = await (
      await ok(await api.get("/api/audits?limit=50", { headers: adminHeaders }))
    ).json();
    expect(audits.items.some((row: { action: string }) => row.action === "scheduler_paused")).toBe(
      true,
    );
    expect(
      audits.items.some((row: { action: string }) => row.action === "scheduler_resumed"),
    ).toBe(true);
  } finally {
    // Never leave the shared stack paused if an assertion failed mid-test.
    await api
      .put("/api/admin/settings/scheduler", {
        headers: adminHeaders,
        data: { paused: false, skip_missed_on_resume: true },
      })
      .catch(() => undefined);
    await api.dispose();
  }
});
