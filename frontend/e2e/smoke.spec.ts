import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, password = PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("LDAP user or local admin").fill(USERNAME);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("sign in, create a task, and land on its design page", async ({ page }) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/tasks$/);

  const session = (await page.context().cookies()).find((cookie) => cookie.name === "session");
  expect(session).toBeTruthy();
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe("Lax");
  expect(session?.path).toBe("/");
  expect(await page.evaluate(() => document.cookie)).not.toContain("session=");

  await page.getByRole("button", { name: "New task" }).click();
  await page.getByPlaceholder("Task name").fill(`E2E smoke ${Date.now()}`);
  await page.getByRole("button", { name: "Create" }).click();

  await expect(page).toHaveURL(/\/tasks\/\d+\/design$/);
  await expect(page.getByText("Design", { exact: true }).first()).toBeVisible();
});

test("a wrong password stays on the sign-in page", async ({ page }) => {
  await signIn(page, "definitely-wrong");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText("Username or password is incorrect")).toBeVisible();
});

test("logout clears the HttpOnly session and the BFF rejects anonymous API calls", async ({
  page,
}) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/tasks$/);

  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.context().cookies()).find((cookie) => cookie.name === "session")).toBeUndefined();
  expect(await page.evaluate(() => document.cookie)).not.toContain("session=");

  const response = await page.request.get("/api/auth/me");
  expect(response.status()).toBe(401);
});
