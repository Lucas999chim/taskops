import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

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
