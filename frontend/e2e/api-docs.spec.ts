import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";

// The visibility test changes a server-wide setting, so keep this file's
// default-eight assertions in a known order.
test.describe.configure({ mode: "serial" });

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("anonymous /api-docs shows the eight Integration operations", async ({ page }) => {
  await page.goto("/api-docs");
  await expect(page.getByRole("heading", { name: "API Reference" })).toBeVisible();
  await expect(page.getByText("Integration API (Public · 8 endpoints)")).toBeVisible();
  await expect(page.locator(".swagger-ui .opblock")).toHaveCount(8);
  await expect(page.locator(".swagger-ui .opblock").first()).toBeVisible();
});

test("a global admin sees the full API and can switch to the Integration subset", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/api-docs");
  await expect(page.getByText("Full API (Admin)")).toBeVisible();
  await expect(page.locator(".swagger-ui .opblock").first()).toBeVisible();
  const fullOperations = await page.locator(".swagger-ui .opblock").count();
  expect(fullOperations).toBeGreaterThan(8);

  await page.getByRole("button", { name: "Integration API" }).click();
  await expect(page.getByText("Integration API (Public · 8 endpoints)")).toBeVisible();
  await expect(page.locator(".swagger-ui .opblock")).toHaveCount(8);
});

test("Try it out exchanges a service account token through the Next.js docs bridge", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/service-accounts", {
    data: { name: `docs-e2e-${Date.now()}`, dag_ids: [] },
  });
  expect(created.status()).toBe(201);
  const account = (await created.json()) as {
    client_id: string;
    client_secret: string;
  };

  await page.goto("/api-docs");
  await page.getByRole("button", { name: "Integration API" }).click();
  const tokenOperation = page
    .locator(".swagger-ui .opblock")
    .filter({ hasText: "/auth/token" });
  await tokenOperation.locator("button.opblock-summary-control").click();
  const execute = tokenOperation.getByRole("button", { name: "Execute" });
  if (!(await execute.isVisible().catch(() => false))) {
    await tokenOperation.getByRole("button", { name: "Try it out" }).click();
  }
  await expect(execute).toBeVisible();
  await tokenOperation.locator("textarea").fill(
    JSON.stringify({
      client_id: account.client_id,
      client_secret: account.client_secret,
    }),
  );
  await tokenOperation.getByRole("button", { name: "Execute" }).click();
  const liveResponse = tokenOperation.locator(".live-responses-table");
  await expect(liveResponse.getByRole("cell", { name: "200", exact: true })).toBeVisible();
  await expect(liveResponse).toContainText("access_token");
});

test("an admin can publish an internal operation with a warning, then reset", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  try {
    await page.goto("/admin?tab=api-docs");
    const card = page.getByTestId("api-docs-visibility-card");
    await expect(card).toBeVisible();
    await expect(page.getByTestId("api-docs-selected-count")).toContainText("8 of");
    await expect(card.getByText("Using defaults")).toBeVisible();

    const search = page.getByRole("searchbox", { name: "Search API operations" });
    await search.fill("users");
    const row = card.locator('[data-operation-key="GET /users"]');
    await expect(row).toBeVisible();
    await expect(row.getByText("Internal / Admin")).toBeVisible();
    const toggle = row.getByRole("switch", { name: "Publish GET /users" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(page.getByTestId("api-docs-selected-count")).toContainText("9 of");
    await expect(
      card.getByText("1 internal/admin operation is published"),
    ).toBeVisible();

    await page.getByTestId("api-docs-save").click();
    await expect(card.getByText("Custom selection")).toBeVisible();

    // An anonymous reader sees the operation in the schema, but the backend
    // still rejects the call and the docs bridge forwards no session.
    const anonymous = await browser.newContext({ baseURL: BASE_URL });
    try {
      const anonymousRequest = anonymous.request;
      const schema = await anonymousRequest.get("/api/openapi.json");
      expect(schema.status()).toBe(200);
      expect(await schema.text()).toContain('"/users"');

      const bridge = await anonymousRequest.get("/api/docs/users");
      expect(bridge.status()).toBe(401);
      const sessionBff = await anonymousRequest.get("/api/users");
      expect(sessionBff.status()).toBe(401);
      const traversal = await anonymousRequest.get("/api/docs/dags/../users");
      expect([401, 404]).toContain(traversal.status());
    } finally {
      await anonymous.close();
    }

    await page.getByTestId("api-docs-reset").click();
    await expect(page.getByTestId("api-docs-selected-count")).toContainText("8 of");
    await expect(card.getByText("Using defaults")).toBeVisible();

    const afterReset = await browser.newContext({ baseURL: BASE_URL });
    try {
      const bridge = await afterReset.request.get("/api/docs/users");
      expect(bridge.status()).toBe(404);
    } finally {
      await afterReset.close();
    }
  } finally {
    await page.request
      .post("/api/admin/settings/api-docs/reset")
      .catch(() => undefined);
  }
});
