import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("LDAP user or local admin").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
}

test("design editing claims the BFF lease and guards unsaved changes", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E design lease ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  await page.goto(`/tasks/${dagId}/design`);
  const addBash = page.getByRole("button", { name: "Bash", exact: true });
  await expect(addBash).toBeEnabled();
  await addBash.click();

  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}/design$`));
});
