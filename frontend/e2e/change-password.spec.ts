import {
  expect,
  request as playwrightRequest,
  test,
  type APIResponse,
  type Page,
} from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

test("local user changes password from the user menu; current session stays and others are revoked", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = Date.now();
  const username = `e2e-pw-${suffix}`;
  const oldPassword = `old-secret-${suffix}`;
  const newPassword = `new-secret-${suffix}`;
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: oldPassword, is_global_admin: false },
    }),
  );

  // A second, independent session for the same account must be revoked.
  const other = await playwrightRequest.newContext({ baseURL: BASE_URL });
  const userContext = await browser.newContext();
  const userPage = await userContext.newPage();
  try {
    await json(
      await other.post("/api/auth/login", {
        data: { username, password: oldPassword },
      }),
    );
    expect((await other.get("/api/auth/me")).status()).toBe(200);

    await signIn(userPage, username, oldPassword);
    const changeButton = userPage.getByRole("button", { name: "Change password" });
    await expect(changeButton).toBeVisible();
    await changeButton.click();

    const dialog = userPage.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Change password" })).toBeVisible();

    // Client-side match feedback keeps the request from being sent.
    await dialog.getByLabel("Current password").fill(oldPassword);
    await dialog.getByLabel("New password", { exact: true }).fill(newPassword);
    await dialog.getByLabel("Confirm new password").fill(`${newPassword}-typo`);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByText("New passwords do not match.")).toBeVisible();

    // Client-side length feedback.
    await dialog.getByLabel("New password", { exact: true }).fill("12345");
    await dialog.getByLabel("Confirm new password").fill("12345");
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(
      dialog.getByText("New password must be at least 6 characters."),
    ).toBeVisible();

    // Server-side rejection for a wrong current password.
    await dialog.getByLabel("Current password").fill("definitely-wrong");
    await dialog.getByLabel("New password", { exact: true }).fill(newPassword);
    await dialog.getByLabel("Confirm new password").fill(newPassword);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByText("Current password is incorrect.")).toBeVisible();
    await expect(dialog).toBeVisible();

    // Successful change: toast, dialog closes, this session stays signed in.
    await dialog.getByLabel("Current password").fill(oldPassword);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(userPage.getByRole("status").filter({ hasText: "Password changed" })).toBeVisible();
    await expect(dialog).toBeHidden();
    expect((await userPage.request.get("/api/auth/me")).status()).toBe(200);

    // The other session was revoked; the old password stops working; the new
    // password signs in cleanly.
    expect((await other.get("/api/auth/me")).status()).toBe(401);
    const oldLogin = await other.post("/api/auth/login", {
      data: { username, password: oldPassword },
    });
    expect(oldLogin.status()).toBe(401);
    const newLogin = await other.post("/api/auth/login", {
      data: { username, password: newPassword },
    });
    await json(newLogin);

    // Audit shows the human-readable label and leaks no password.
    await page.goto("/audit");
    await page.getByLabel("Search audit entries").fill(username);
    const row = page
      .getByRole("row")
      .filter({ hasText: username })
      .filter({ hasText: "Password changed" });
    await expect(row).toHaveCount(1);
    await expect(row).toBeVisible();
    const auditText = await page.locator("body").innerText();
    expect(auditText).not.toContain(oldPassword);
    expect(auditText).not.toContain(newPassword);
  } finally {
    await userContext.close();
    await other.dispose();
  }
});

test("built-in local admin also sees the Change password entry", async ({ page }) => {
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  await expect(page.getByRole("button", { name: "Change password" })).toBeVisible();
});
