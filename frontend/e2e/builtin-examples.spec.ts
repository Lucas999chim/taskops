import { expect, test, type Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

const EXAMPLE_NAMES = [
  "01 Hello Parameters",
  "02 XCom ETL Pipeline",
  "03 Fan-out Fan-in",
  "04 Branch and Diamond Join",
  "05 Partial Failure and Cleanup",
  "06 Retry and Context",
  "07 Shell and Python Hybrid",
  "08 Custom Plugin Demo",
  "09 Branch and Short Circuit",
  "10 Date Macros and File Archive",
  "11 Wait and Python Sensor",
  "12 Cross-Task Orchestration",
];

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function openExamplesFolder(page: Page) {
  await page.goto("/tasks");
  const openFolder = page.getByRole("button", { name: "Open folder Examples" });
  await expect(openFolder).toBeVisible();
  await openFolder.click();
  await expect(page.getByRole("link", { name: EXAMPLE_NAMES[0], exact: true })).toBeVisible();
}

test("the seeded Examples folder lists all twelve runnable tasks", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await openExamplesFolder(page);

  for (const name of EXAMPLE_NAMES) {
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
  }

  // Run the parameter example from its own run tab, in place.
  await page.getByRole("link", { name: EXAMPLE_NAMES[0], exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/\d+/);
  await expect(page.getByRole("button", { name: "Run task" })).toBeVisible();
  await page.getByRole("button", { name: "Run task" }).click();

  await expect(page.getByRole("button", { name: "Expand all" })).toBeEnabled({ timeout: 60_000 });
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(page.getByText("Rendered from the run input form at execution time.")).toBeVisible({
    timeout: 60_000,
  });
});

test("the admin switch hides and restores the Examples folder immediately", async ({ page }) => {
  await signIn(page);
  await page.goto("/admin?tab=folders");

  const toggle = page.getByRole("switch", { name: "Show built-in examples" });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByText("Built-in examples are hidden from task lists")).toBeVisible();

  await page.goto("/tasks");
  await expect(page.getByRole("button", { name: "Open folder Examples" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: EXAMPLE_NAMES[0], exact: true })).toHaveCount(0);

  await page.goto("/admin?tab=folders");
  const restored = page.getByRole("switch", { name: "Show built-in examples" });
  await expect(restored).toHaveAttribute("aria-checked", "false");
  await restored.click();
  await expect(restored).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("Built-in examples are visible again")).toBeVisible();

  await openExamplesFolder(page);
  for (const name of EXAMPLE_NAMES) {
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
  }
});
