import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("admin create forms open in modals, reset on escape, and add rows", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  await signIn(page);

  // Teams: Escape closes and clears the draft field.
  await page.goto("/admin?tab=teams");
  const createTeam = page.getByRole("button", { name: /Create team/ });
  await createTeam.click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Create team" })).toBeVisible();
  await dialog.getByLabel("Team name").fill(`Draft team ${suffix}`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await createTeam.click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Team name")).toHaveValue("");
  await dialog.getByLabel("Team name").fill(`E2E modal team ${suffix}`);
  await dialog.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByText(`E2E modal team ${suffix}`)).toBeVisible({ timeout: 20_000 });

  // Roles: name plus permissions submit from the modal.
  await page.goto("/admin?tab=roles");
  await page.getByRole("button", { name: /Create role/ }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Create role" })).toBeVisible();
  await dialog.getByLabel("Custom role name").fill(`E2E modal role ${suffix}`);
  await dialog.getByRole("checkbox", { name: "Run task" }).check();
  await dialog.getByRole("button", { name: "Create role" }).click();
  await expect(page.getByText(`E2E modal role ${suffix}`)).toBeVisible({ timeout: 20_000 });

  // Folders: the admin tab no longer keeps a permanent create row.
  await page.goto("/admin?tab=folders");
  await page.getByRole("button", { name: /Create folder/ }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Create folder" })).toBeVisible();
  await dialog.getByLabel("Folder name").fill(`E2E modal folder ${suffix}`);
  await dialog.getByRole("button", { name: "Create folder" }).click();
  await expect(page.getByText(`E2E modal folder ${suffix}`)).toBeVisible({ timeout: 20_000 });

  // Legacy ?tab=ldap redirects/falls back to Users; no LDAP Mapping tab exists.
  await page.goto("/admin?tab=ldap");
  await expect(page.getByRole("tab", { name: "Users" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "LDAP Mapping" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Users directory" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "LDAP Allowlist" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "+ Add user" })).toBeVisible();
  await expect(page.getByRole("button", { name: "+ Allow LDAP user" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "+ Create local user" })).toHaveCount(0);
});
