import { expect, test } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

const EXPECTED_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
};

function expectSecurityHeaders(headers: Record<string, string>, label: string) {
  for (const [name, expected] of Object.entries(EXPECTED_HEADERS)) {
    expect(headers[name], `${label}: ${name}`).toBe(expected);
  }
}

test("Next.js pages send security headers on real HTTP responses", async ({ page, request }) => {
  test.setTimeout(60_000);

  // Unauthenticated login page.
  const login = await request.get("/login", { maxRedirects: 0 });
  expect(login.status(), login.url()).toBe(200);
  expectSecurityHeaders(login.headers(), "GET /login");

  // Unauthenticated "/" is redirected by middleware; the real response still carries headers.
  const redirected = await request.get("/", { maxRedirects: 0 });
  expect([307, 308]).toContain(redirected.status());
  expectSecurityHeaders(redirected.headers(), "GET / unauthenticated");

  // Signed-in dashboard HTML response.
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);

  const dashboard = await page.request.get("/", { maxRedirects: 0 });
  expect(dashboard.status(), dashboard.url()).toBe(200);
  expect(dashboard.headers()["content-type"]).toContain("text/html");
  expectSecurityHeaders(dashboard.headers(), "GET / signed-in");

  const runs = await page.request.get("/runs", { maxRedirects: 0 });
  expect(runs.status(), runs.url()).toBe(200);
  expectSecurityHeaders(runs.headers(), "GET /runs signed-in");
});
