import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function roleId(page: Page, name: string) {
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const row = roles.find((item) => item.name === name);
  expect(row, `role ${name}`).toBeTruthy();
  return row!.id;
}

async function grantTask(page: Page, dagId: number, username: string, roleName: string) {
  const current = (await json(await page.request.get(`/api/dags/${dagId}/acls`))) as {
    entries: Array<Record<string, unknown>>;
  };
  const saved = await page.request.put(`/api/dags/${dagId}/acls`, {
    data: {
      entries: [
        ...current.entries.map((entry) => ({
          subject_type: entry.subject_type,
          subject_id: entry.subject_id,
          role_id: entry.role_id,
          effect: entry.effect,
        })),
        {
          subject_type: "user",
          subject_id: username,
          role_id: await roleId(page, roleName),
          effect: "allow",
        },
      ],
    },
  });
  await json(saved);
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function json(response: APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

test("Task Settings saves failure alerts and reports per-channel test results", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const smtpName = `E2E Alert SMTP ${suffix}`;
  const httpName = `E2E Alert Webhook ${suffix}`;
  const taskName = `E2E Alert Task ${suffix}`;

  // Loopback port 1 refuses immediately. Both channels are live deliveries, so
  // Send Test Alert returns real per-channel failures quickly in compose.
  const smtp = await json(
    await page.request.post("/api/smtp-connections", {
      data: {
        name: smtpName,
        host: "127.0.0.1",
        port: 1,
        security: "none",
        from_address: "alerts@example.com",
      },
    }),
  );
  const http = await json(
    await page.request.post("/api/http-connections", {
      data: {
        name: httpName,
        base_url: "http://127.0.0.1:1/",
      },
    }),
  );
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: taskName, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: {
        definition: {
          nodes: [
            {
              id: "say",
              display_name: "Say",
              operator: "bash",
              config: { command: "echo failure-alerts-e2e" },
              position: { x: 320, y: 120 },
            },
          ],
          edges: [],
        },
      },
    }),
  );

  // Task Settings -> Failure Alerts is the single entry point.
  await page.goto(`/tasks/${dagId}`);
  await expect(page.getByRole("heading", { name: taskName })).toBeVisible();
  await page.getByRole("button", { name: "Task actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Failure Alerts" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Export JSON" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Design" }).click();
  await page.getByRole("button", { name: "Task settings" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole("tab", { name: "Failure Alerts" }).click();
  await expect(page.getByRole("tab", { name: "Failure Alerts" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  const drawer = page.getByRole("dialog");
  const master = drawer.getByRole("switch", { name: "Enable failure alerts" });
  const emailEnabled = drawer.getByRole("switch", { name: "Email alerts enabled" });
  const webhookEnabled = drawer.getByRole("switch", { name: "Webhook alerts enabled" });
  await expect(master).toBeVisible();
  await expect(master).not.toBeChecked();
  await expect(emailEnabled).toBeDisabled();

  await master.click();
  await expect(emailEnabled).toBeEnabled();
  await emailEnabled.click();
  await webhookEnabled.click();

  await chooseSelect(drawer.getByLabel("SMTP connection"), smtpName);
  await chooseSelect(drawer.getByLabel("HTTP connection"), httpName);

  // Inline validation blocks invalid addresses and host-overriding paths.
  const toInput = drawer.getByLabel("Email To");
  await toInput.fill("not-an-email");
  await expect(drawer.getByText("Enter valid email addresses separated by commas.")).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await toInput.fill("ops@example.com, oncall@example.com");
  await drawer.getByLabel("Email Cc").fill("cc@example.com");
  await drawer.getByLabel("Email Bcc").fill("bcc@example.com");

  const pathInput = drawer.getByLabel("Webhook path");
  await pathInput.fill("https://evil.example/collect");
  await expect(
    drawer.getByText("Use a relative path such as /webhooks/taskops."),
  ).toBeVisible();
  await pathInput.fill("/hooks/taskops");

  // SLA warning threshold: optional, whole seconds, 60..604800.
  const slaInput = drawer.getByLabel("SLA warning threshold (seconds)");
  await expect(slaInput).toHaveValue("");
  await slaInput.fill("30");
  await expect(drawer.getByText("Enter at least 60 seconds (1 minute).")).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await slaInput.fill("604801");
  await expect(drawer.getByText("Enter at most 604800 seconds (7 days).")).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await slaInput.fill("300");
  await expect(
    drawer.getByText("Fires after 5 minutes (300 seconds) of active run time."),
  ).toBeVisible();

  const save = drawer.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(drawer.getByText("Failure alerts saved")).toBeVisible();
  await expect(drawer.getByRole("tab", { name: /^Failure Alerts/ }).getByText("Unsaved")).toHaveCount(
    0,
  );

  const saved = (await json(
    await page.request.get(`/api/dags/${dagId}/failure-alerts`),
  )) as {
    alert_on_failure: boolean;
    email_enabled: boolean;
    email_to: string[];
    email_cc: string[];
    email_bcc: string[];
    smtp_connection_id: number | null;
    webhook_enabled: boolean;
    webhook_path: string;
    http_connection_id: number | null;
    sla_seconds: number | null;
  };
  expect(saved.alert_on_failure).toBe(true);
  expect(saved.email_enabled).toBe(true);
  expect(saved.email_to).toEqual(["ops@example.com", "oncall@example.com"]);
  expect(saved.email_cc).toEqual(["cc@example.com"]);
  expect(saved.email_bcc).toEqual(["bcc@example.com"]);
  expect(saved.smtp_connection_id).toBe(smtp.id as number);
  expect(saved.webhook_enabled).toBe(true);
  expect(saved.webhook_path).toBe("/hooks/taskops");
  expect(saved.http_connection_id).toBe(http.id as number);
  expect(saved.sla_seconds).toBe(300);

  const audits = (await json(
    await page.request.get("/api/audits?action=failure_alerts_updated&limit=50"),
  )) as { items: Array<{ resource_id: string; detail: Record<string, unknown> }> };
  const audit = audits.items.find((item) => item.resource_id === String(dagId));
  expect(audit?.detail.alert_on_failure).toBe(true);
  expect(audit?.detail.sla_seconds).toBe(300);

  // Send Test Alert sends live through both enabled channels and shows each result.
  await drawer.getByRole("button", { name: "Send Test Alert" }).click();
  const results = drawer.getByTestId("failure-alert-test-results");
  await expect(results).toBeVisible({ timeout: 20_000 });
  await expect(drawer.getByTestId("failure-alert-email-result")).toContainText("Email: Failed");
  await expect(drawer.getByTestId("failure-alert-webhook-result")).toContainText("Webhook: Failed");

  // Reopening the drawer shows the persisted values.
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("heading", { name: "Task settings" })).toHaveCount(0);
  await page.getByRole("button", { name: "Task settings" }).click();
  await page.getByRole("tab", { name: "Failure Alerts" }).click();
  const reopened = page.getByRole("dialog");
  await expect(reopened.getByRole("switch", { name: "Enable failure alerts" })).toBeChecked();
  await expect(reopened.getByRole("switch", { name: "Email alerts enabled" })).toBeChecked();
  await expect(reopened.getByRole("switch", { name: "Webhook alerts enabled" })).toBeChecked();
  await expect(reopened.getByLabel("Email To")).toHaveValue("ops@example.com, oncall@example.com");
  await expect(reopened.getByLabel("Email Cc")).toHaveValue("cc@example.com");
  await expect(reopened.getByLabel("Email Bcc")).toHaveValue("bcc@example.com");
  await expect(reopened.getByLabel("Webhook path")).toHaveValue("/hooks/taskops");
  await expect(reopened.getByLabel("SMTP connection")).toHaveValue(smtpName);
  await expect(reopened.getByLabel("HTTP connection")).toHaveValue(httpName);
  await expect(reopened.getByLabel("SLA warning threshold (seconds)")).toHaveValue("300");
  await reopened.getByRole("button", { name: "Cancel", exact: true }).click();

  expect(errors).toEqual([]);
});

test("Viewer reads saved failure alerts from Task settings without edit or test controls", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await signIn(page);
  const suffix = `${Date.now()}`;
  const username = `alerts-viewer-${suffix}`;
  const taskName = `E2E Viewer Alert Task ${suffix}`;
  const smtp = await json(
    await page.request.post("/api/smtp-connections", {
      data: {
        name: `E2E Viewer SMTP ${suffix}`,
        host: "127.0.0.1",
        port: 1,
        security: "none",
        from_address: "alerts@example.com",
      },
    }),
  );
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: taskName, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  await json(
    await page.request.put(`/api/dags/${dagId}/failure-alerts`, {
      data: {
        alert_on_failure: true,
        email_enabled: true,
        email_to: ["ops@example.com"],
        email_cc: [],
        email_bcc: [],
        smtp_connection_id: smtp.id as number,
        webhook_enabled: false,
        webhook_path: "",
        http_connection_id: null,
        sla_seconds: 600,
      },
    }),
  );
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
  await grantTask(page, dagId, username, "Viewer");

  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await signIn(page, username, "secret123");
  await page.goto(`/tasks/${dagId}`);
  await expect(page.getByRole("heading", { name: taskName })).toBeVisible();
  // The task actions menu no longer duplicates Failure Alerts.
  await page.getByRole("button", { name: "Task actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Failure Alerts" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Export JSON" })).toBeVisible();
  await page.keyboard.press("Escape");
  // Viewers open the same read-only Task Settings from the header.
  await page.getByRole("button", { name: "Task settings" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Task Settings" })).toBeVisible();
  await expect(dialog.getByTestId("failure-alerts-readonly")).toContainText("Read-only.");
  await expect(dialog.getByTestId("failure-alerts-readonly")).toContainText("ops@example.com");
  await expect(dialog.getByTestId("failure-alerts-readonly")).toContainText(
    "10 minutes (600 seconds)",
  );
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Send Test Alert" })).toHaveCount(0);

  const forbiddenPut = await page.request.put(`/api/dags/${dagId}/failure-alerts`, {
    data: { alert_on_failure: false },
  });
  expect(forbiddenPut.status()).toBe(403);
  const forbiddenTest = await page.request.post(`/api/dags/${dagId}/failure-alerts/test`);
  expect(forbiddenTest.status()).toBe(403);
  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  expect(errors).toEqual([]);
});
