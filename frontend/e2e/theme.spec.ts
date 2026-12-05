import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const STORAGE_KEY = "task-orchestrator-theme";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("LDAP user or local admin").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
}

async function isDark(page: Page) {
  return page.evaluate(() => document.documentElement.classList.contains("dark"));
}

test("theme switch persists and the command palette navigates", async ({ page }) => {
  await signIn(page);

  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect.poll(() => isDark(page)).toBe(true);
  expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)).toBe("dark");

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await page.getByRole("option", { name: /Runs/ }).click();
  await expect(page).toHaveURL(/\/runs$/);

  await page.getByRole("button", { name: "Light theme" }).click();
  await expect.poll(() => isDark(page)).toBe(false);
  expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)).toBe("light");

  // The preference survives a reload and is applied before hydration finishes.
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect.poll(() => isDark(page)).toBe(true);
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/dark/);
  expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY)).toBe("dark");
});
