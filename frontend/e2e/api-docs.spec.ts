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

/** Sidebar entries Scalar renders for HTTP operations. */
function operationLinks(page: Page) {
  return page.locator(
    '.t-doc__sidebar a[href^="#GET/"], .t-doc__sidebar a[href^="#POST/"], .t-doc__sidebar a[href^="#PUT/"], .t-doc__sidebar a[href^="#PATCH/"], .t-doc__sidebar a[href^="#DELETE/"]',
  );
}

async function returnToTaskOps(page: Page) {
  const backLink = page.getByRole("link", { name: "Back to TaskOps" });
  await expect(backLink).toBeVisible();
  await expect(backLink).toBeEnabled();
  await expect(backLink).toHaveAttribute("href", "/");
  const navigation = page.waitForURL((url) => url.pathname === "/", {
    timeout: 20_000,
  });
  await backLink.click();
  await navigation;
  await expect(page).toHaveURL(/\/$/, { timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible({
    timeout: 20_000,
  });
}

test("anonymous /api-docs renders the eight Integration operations in Scalar", async ({
  page,
}) => {
  const external: string[] = [];
  const consoleErrors: string[] = [];
  const unauthorized: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (
      !url.startsWith(BASE_URL) &&
      !url.startsWith("data:") &&
      !url.startsWith("blob:")
    ) {
      external.push(url);
    }
  });
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("response", (response) => {
    if (response.status() === 401) unauthorized.push(`${response.status()} ${response.url()}`);
  });

  const sessionProbe = await page.request.get("/api/auth/session");
  expect(sessionProbe.status()).toBe(200);
  expect(await sessionProbe.json()).toEqual({ authenticated: false, user: null });

  await page.goto("/api-docs");
  await expect(page.getByRole("heading", { name: "API Reference" })).toBeVisible();
  await expect(page.getByText("Integration API (Public · 8 endpoints)")).toBeVisible();
  await expect(page.getByText("Sign in as a global admin")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Back to TaskOps" })).toHaveCount(0);
  await expect(page.getByTestId("scalar-api-reference")).toBeVisible();
  await expect(page.locator(".scalar-app").first()).toBeVisible();
  await expect(operationLinks(page)).toHaveCount(8);
  await expect(page.locator(".t-doc__sidebar")).toContainText("Search");

  // The whole reference is bundled locally: no CDN, font host or proxy.
  expect(external).toEqual([]);
  // Anonymous docs load with a non-401 session probe and a clean console.
  expect(unauthorized).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("a global admin sees the full API and can switch to the Integration subset", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/api-docs");
  await expect(page.getByText("Full API (Admin)")).toBeVisible();
  const backLink = page.getByRole("link", { name: "Back to TaskOps" });
  await expect(backLink).toBeVisible();
  await expect(page.getByTestId("scalar-api-reference")).toBeVisible();
  await expect(operationLinks(page).first()).toBeVisible();
  const fullOperations = await operationLinks(page).count();
  expect(fullOperations).toBeGreaterThan(8);

  await page.getByRole("button", { name: "Integration API" }).click();
  await expect(page.getByText("Integration API (Public · 8 endpoints)")).toBeVisible();
  await expect(operationLinks(page)).toHaveCount(8);

  await returnToTaskOps(page);
});

test("a signed-in non-admin user sees Back to TaskOps on /api-docs and can return home", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const username = `docs-user-${stamp}`;
  const password = "password-123";
  const created = await page.request.post("/api/local-users", {
    data: { username, password, is_global_admin: false, team_ids: [] },
  });
  expect(created.status()).toBe(201);
  const user = (await created.json()) as { id: number };

  const userContext = await browser.newContext({ baseURL: BASE_URL });
  try {
    const userPage = await userContext.newPage();
    await userPage.goto("/login");
    await userPage.getByPlaceholder("Username").fill(username);
    await userPage.locator('input[type="password"]').fill(password);
    await userPage.getByRole("button", { name: "Sign in" }).click();
    await expect(userPage).toHaveURL(/\/$/);

    await userPage.goto("/api-docs");
    await expect(userPage.getByText(`Signed in as ${username}`)).toBeVisible();
    await expect(userPage.getByText("Integration API (Public · 8 endpoints)")).toBeVisible();
    await returnToTaskOps(userPage);
  } finally {
    await userContext.close();
    await page.request.delete(`/api/local-users/${user.id}`).catch(() => undefined);
  }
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
  await expect(page.getByText("Integration API (Public · 8 endpoints)")).toBeVisible();

  const tokenRequest = page
    .locator("button", { hasText: "Test Request" })
    .filter({ hasText: "/auth/token" })
    .first();
  await expect(tokenRequest).toBeVisible();
  await tokenRequest.scrollIntoViewIfNeeded();
  await tokenRequest.click();

  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type(
    JSON.stringify({
      client_id: account.client_id,
      client_secret: account.client_secret,
    }),
  );

  await page.locator('button[data-addressbar-action="send"]:visible').first().click();
  await expect(page.getByTestId("response-body-raw")).toContainText("access_token", {
    timeout: 15_000,
  });
  await expect(page.getByText("200 OK", { exact: true })).toBeVisible();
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
