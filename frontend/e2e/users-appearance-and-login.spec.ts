import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const SHOTS_DIR = process.env.USERS_APPEARANCE_SHOTS_DIR ?? "";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((next) => {
    window.localStorage.setItem("taskops-theme", next);
    document.documentElement.classList.toggle("dark", next === "dark");
    document.documentElement.style.colorScheme = next;
  }, theme);
}

async function maybeShot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  await page.screenshot({ path: `${SHOTS_DIR}/${name}.png`, fullPage: false });
}

test("clean login card, 10 admin tabs with legacy aliases, lean Appearance live updates, and safe /api-docs return path", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);

  // 1. Clean /login copy.
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(
    page.getByText(/Sign in with your local account or LDAP directory account/i),
  ).toHaveCount(0);
  await expect(
    page.getByText(/Local accounts and mapped LDAP identities can sign in/i),
  ).toHaveCount(0);
  await expect(
    page.getByText(/Session cookies are HttpOnly and expire after 12 hours/i),
  ).toHaveCount(0);
  await setTheme(page, "light");
  await maybeShot(page, "login-light");
  await setTheme(page, "dark");
  await maybeShot(page, "login-dark");
  await setTheme(page, "light");

  // 2. Sign in and verify 10 Admin tabs + legacy aliases.
  await signIn(page);
  await page.goto("/admin?tab=ldap");
  await expect(page).toHaveURL(/\/admin\?tab=users$/);
  await expect(page.getByRole("tab")).toHaveCount(10);
  for (const label of [
    "Users",
    "Teams",
    "Roles",
    "Folders",
    "Appearance",
    "API Clients",
    "API Docs",
    "Plugins",
    "Audit Log",
    "System Health",
  ]) {
    await expect(page.getByRole("tab", { name: label })).toBeVisible();
  }
  await expect(page.getByRole("tab", { name: "LDAP Mapping" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Users directory" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "LDAP Allowlist" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "+ Add user" })).toBeVisible();
  await expect(page.getByRole("button", { name: "+ Allow LDAP user" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "+ Create local user" })).toHaveCount(0);
  await setTheme(page, "light");
  await maybeShot(page, "admin-users-light");
  await setTheme(page, "dark");
  await maybeShot(page, "admin-users-dark");
  await setTheme(page, "light");

  // 3. Legacy ?tab=branding normalizes to ?tab=appearance; ONLY two cards exist.
  await page.goto("/admin?tab=branding");
  await expect(page).toHaveURL(/\/admin\?tab=appearance$/);
  await expect(page.getByTestId("brand-icon-card")).toBeVisible();
  await expect(page.getByTestId("workspace-identity-card")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Logo & Favicon" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Workspace Identity" })).toBeVisible();
  await expect(page.getByText(/Default Theme/i)).toHaveCount(0);
  await expect(page.getByText(/Login Page Notice/i)).toHaveCount(0);
  await expect(page.getByText(/Login notice/i)).toHaveCount(0);

  // Edit Workspace Identity and verify live update across header, <title>, and /login.
  try {
    await page.getByTestId("workspace-name-input").fill("Acme Ops");
    await page.getByTestId("workspace-tagline-input").fill("Internal automation hub");
    await expect(page.getByTestId("workspace-identity-preview")).toContainText("Acme Ops");
    await expect(page.getByTestId("workspace-identity-preview")).toContainText(
      "Internal automation hub",
    );
    await page.getByTestId("workspace-identity-save").click();
    await expect(page.locator("header").first()).toContainText("Acme Ops");
    await expect(page.locator("header").first()).toContainText("Internal automation hub");
    await expect.poll(() => page.title()).toContain("Acme Ops");

    await setTheme(page, "light");
    await maybeShot(page, "admin-appearance-light");
    await setTheme(page, "dark");
    await maybeShot(page, "admin-appearance-dark");
    await setTheme(page, "light");

    const anon = await browser.newContext({ baseURL: page.url().split("/admin")[0] });
    try {
      const loginPage = await anon.newPage();
      await loginPage.goto("/login");
      await expect(loginPage.locator("main")).toContainText("Acme Ops");
      await expect(loginPage.locator("main")).toContainText("Internal automation hub");
      await expect.poll(() => loginPage.title()).toContain("Acme Ops");
    } finally {
      await anon.close();
    }

    // Reset back to defaults.
    await page.getByTestId("workspace-identity-reset").click();
    await expect(page.locator("header").first()).toContainText("TaskOps");
    await expect(page.locator("header").first()).toContainText("Task control plane");
    await expect.poll(() => page.title()).toContain("TaskOps");
  } finally {
    await page.request
      .patch("/api/admin/settings/appearance", {
        data: { workspace_name: "TaskOps", workspace_tagline: "Task control plane" },
      })
      .catch(() => undefined);
  }

  // 4. /api-docs Back to TaskOps returns to previous TaskOps route & blocks Open Redirect.
  await page.goto("/admin?tab=api-docs");
  const openDocs = page.getByRole("link", { name: "Open API Reference" });
  await expect(openDocs).toBeVisible();
  await expect(openDocs).toHaveAttribute(
    "href",
    "/api-docs?from=%2Fadmin%3Ftab%3Dapi-docs",
  );
  await openDocs.click();
  await expect(page).toHaveURL(/\/api-docs\?from=%2Fadmin%3Ftab%3Dapi-docs$/);
  await setTheme(page, "light");
  await maybeShot(page, "api-docs-light");
  await setTheme(page, "dark");
  await maybeShot(page, "api-docs-dark");
  await setTheme(page, "light");

  const backLink = page.getByRole("link", { name: "Back to TaskOps" });
  await expect(backLink).toHaveAttribute("href", "/admin?tab=api-docs");
  await backLink.click();
  await expect(page).toHaveURL(/\/admin\?tab=api-docs$/);

  for (const evil of ["https://evil.com", "//evil.com", "javascript:alert(1)"]) {
    await page.goto(`/api-docs?from=${encodeURIComponent(evil)}`);
    const safeBack = page.getByRole("link", { name: "Back to TaskOps" });
    await expect(safeBack).toHaveAttribute("href", "/");
  }
});
