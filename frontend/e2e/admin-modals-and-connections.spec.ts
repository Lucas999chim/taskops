import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const SHOTS_DIR = process.env.ADMIN_SHOTS_DIR ?? "";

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
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(theme === "dark");
}

async function maybeShot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  await page.screenshot({ path: `${SHOTS_DIR}/${name}.png`, fullPage: false });
}

test("admin modals, blocking secret dialog, unified connections, and clean headers", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  await signIn(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  // 1. Seed a team with 10 members, a folder, and all 4 connection types.
  const teamResp = await page.request.post("/api/teams", {
    data: { name: `E2E admin team ${suffix}` },
  });
  expect(teamResp.status(), await teamResp.text()).toBe(201);
  const team = (await teamResp.json()) as { id: number; name: string };
  for (let i = 1; i <= 10; i++) {
    const added = await page.request.post(`/api/teams/${team.id}/members`, {
      data: { username: `admin-member-${suffix}-${String(i).padStart(2, "0")}` },
    });
    expect([200, 201]).toContain(added.status());
  }

  const folderResp = await page.request.post("/api/folders", {
    data: { name: `E2E admin folder ${suffix}` },
  });
  expect([200, 201]).toContain(folderResp.status());

  const dsResp = await page.request.post("/api/data-sources", {
    data: {
      name: `E2E admin PG ${suffix}`,
      jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
      driver: "postgresql",
      username: "orchestrator",
      password: "change-me",
    },
  });
  expect([200, 201]).toContain(dsResp.status());
  const hostResp = await page.request.post("/api/hosts", {
    data: { name: `E2E admin SSH ${suffix}`, hostname: "10.0.0.99", port: 22 },
  });
  expect([200, 201]).toContain(hostResp.status());
  const httpResp = await page.request.post("/api/http-connections", {
    data: { name: `E2E admin HTTP ${suffix}`, base_url: "https://admin.example.test/api" },
  });
  expect([200, 201]).toContain(httpResp.status());
  const smtpResp = await page.request.post("/api/smtp-connections", {
    data: {
      name: `E2E admin SMTP ${suffix}`,
      host: "smtp.admin.example.test",
      port: 587,
      security: "starttls",
      from_address: "ops@admin.example.test",
    },
  });
  expect([200, 201]).toContain(smtpResp.status());

  // 2. Clean headers on top-level views.
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(
    page.getByText("Operational health across every task you can view, in Macau time."),
  ).toHaveCount(0);
  await setTheme(page, "light");
  await maybeShot(page, "dashboard-light");
  await setTheme(page, "dark");
  await maybeShot(page, "dashboard-dark");
  await setTheme(page, "light");

  await page.goto("/runs");
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible();
  await expect(page.getByText(/Formal runs newest first across tasks/i)).toHaveCount(0);

  await page.goto("/variables");
  await expect(page.getByRole("heading", { name: "Variables" })).toBeVisible();
  await expect(page.getByText(/Centralized Variables shared by every operator/i)).toHaveCount(0);

  // 3. LDAP allowlist lives inside the unified + Add user modal.
  await page.goto("/admin?tab=users");
  await expect(page.getByRole("tab")).toHaveCount(10);
  await expect(page.getByText(/Strict allow-list/i)).toHaveCount(0);
  await expect(page.getByLabel("LDAP username")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "LDAP Allowlist" })).toHaveCount(0);
  await page.getByRole("button", { name: "+ Add user" }).click();
  const allowlistDialog = page.getByRole("dialog");
  await expect(allowlistDialog.getByRole("heading", { name: "Add user" })).toBeVisible();
  await expect(allowlistDialog.getByRole("button", { name: "LDAP user", exact: true })).toBeVisible();
  await expect(allowlistDialog.getByRole("button", { name: "Local user", exact: true })).toBeVisible();
  const ldapUser = `admin-ldap-${suffix}`;
  await allowlistDialog.getByLabel("LDAP username").fill(ldapUser);
  await setTheme(page, "light");
  await maybeShot(page, "allowlist-modal-light");
  await setTheme(page, "dark");
  await maybeShot(page, "allowlist-modal-dark");
  await setTheme(page, "light");
  await allowlistDialog.getByRole("button", { name: "Allow user", exact: true }).click();
  await expect(allowlistDialog).toBeHidden();
  await page.getByLabel("Search users").fill(ldapUser);
  const allowlistRow = page.getByRole("row").filter({ hasText: ldapUser });
  await expect(allowlistRow).toBeVisible();
  await expect(allowlistRow).toContainText("LDAP");
  await expect(allowlistRow).toContainText("Pending");

  // 4. Teams compact row + Manage members modal with visible Team admin switch labels (OFF & ON).
  await page.getByRole("tab", { name: "Teams" }).click();
  await page.getByLabel("Search teams").fill(team.name);
  const teamRow = page.getByRole("row").filter({ hasText: team.name });
  await expect(teamRow).toContainText("10 members");
  await expect(teamRow).toContainText("+7 more");
  await teamRow.getByRole("button", { name: `Actions for ${team.name}` }).click();
  await page.getByRole("menuitem", { name: "Manage members", exact: true }).click();
  const membersDialog = page.getByRole("dialog");
  await expect(membersDialog.getByRole("heading", { name: `Manage members · ${team.name}` })).toBeVisible();
  // Every member row shows an explicit "Team admin" label even when OFF.
  const firstMember = `admin-member-${suffix}-01`;
  await expect(membersDialog.getByText("Team admin")).toHaveCount(10);
  const firstSwitch = membersDialog.getByRole("switch", { name: `Team admin for ${firstMember}` });
  await expect(firstSwitch).toHaveAttribute("aria-checked", "false");
  await firstSwitch.click();
  await expect(firstSwitch).toHaveAttribute("aria-checked", "true");
  await setTheme(page, "light");
  await maybeShot(page, "teams-manage-members-light");
  await setTheme(page, "dark");
  await maybeShot(page, "teams-manage-members-dark");
  await setTheme(page, "light");
  await membersDialog.getByRole("button", { name: "Done" }).click();
  await expect(membersDialog).toBeHidden();
  await expect(teamRow).toContainText("1 admin");

  // 5. Folders Access opens in a Modal.
  await page.getByRole("tab", { name: "Folders" }).click();
  await page.getByLabel("Search folders").fill(`E2E admin folder ${suffix}`);
  await page
    .getByRole("row")
    .filter({ hasText: `E2E admin folder ${suffix}` })
    .getByRole("button", { name: `Actions for E2E admin folder ${suffix}` })
    .click();
  await page.getByRole("menuitem", { name: "Access", exact: true }).click();
  const aclDialog = page.getByRole("dialog");
  await expect(aclDialog.getByRole("heading", { name: `Access · E2E admin folder ${suffix}` })).toBeVisible();
  await aclDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(aclDialog).toBeHidden();

  // 6. API Clients blocking Secret modal & Manage secrets modal.
  await page.getByRole("tab", { name: "API Clients" }).click();
  const clientName = `E2E admin client ${suffix}`;
  await page.getByRole("button", { name: "+ Create service account" }).click();
  await page.getByLabel("Service account name").fill(clientName);
  await page.getByRole("button", { name: "Create service account", exact: true }).click();
  const secretDialog = page.getByRole("dialog");
  await expect(secretDialog.getByRole("heading", { name: `Secret created for ${clientName}` })).toBeVisible();
  await expect(secretDialog.getByText("Client ID", { exact: true })).toHaveCount(0);
  await expect(secretDialog.getByRole("button", { name: "Copy Client secret" })).toBeVisible();
  await expect(secretDialog.getByRole("button", { name: "Close" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.mouse.click(12, 12);
  await expect(secretDialog).toBeVisible();
  await setTheme(page, "light");
  await maybeShot(page, "api-client-secret-modal-light");
  await setTheme(page, "dark");
  await maybeShot(page, "api-client-secret-modal-dark");
  await setTheme(page, "light");
  await secretDialog.getByRole("button", { name: "I saved it" }).click();
  await expect(secretDialog).toBeHidden();

  // Add a second secret via Manage secrets modal and revoke one.
  await page.getByLabel("Search service accounts").fill(clientName);
  const clientRow = page.getByRole("row").filter({ hasText: clientName });
  await expect(clientRow).toContainText("1 active");
  await expect(clientRow.getByRole("button", { name: "Manage secrets" })).toHaveCount(0);
  await expect(clientRow.getByRole("button", { name: "Add secret" })).toHaveCount(0);
  await clientRow.getByRole("button", { name: `Actions for ${clientName}` }).click();
  await page.getByRole("menuitem", { name: "Manage secrets", exact: true }).click();
  const manageSecretsDialog = page.getByRole("dialog");
  await manageSecretsDialog.getByRole("button", { name: "+ Add secret" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: `Secret created for ${clientName}` })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "I saved it" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: `Manage secrets · ${clientName}` })).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("2 active");
  await page.getByRole("dialog").getByRole("button", { name: "Revoke" }).first().click();
  await page.getByRole("menuitem", { name: "Revoke" }).click();
  await expect(page.getByRole("dialog")).toContainText("1 active · 1 revoked");
  await page.getByRole("dialog").getByRole("button", { name: "Show revoked (1)" }).click();
  await setTheme(page, "light");
  await maybeShot(page, "api-client-manage-secrets-light");
  await setTheme(page, "dark");
  await maybeShot(page, "api-client-manage-secrets-dark");
  await setTheme(page, "light");
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await expect(clientRow).toContainText("1 active · 1 revoked");

  // 7. Unified Connections table with filter pills, search, legacy ?tab=, and + New connection dropdown.
  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "Connections" })).toBeVisible();
  await expect(page.getByText(/Passwords and private keys are stored when you save/i)).toHaveCount(0);
  await page.getByLabel("Search connections").fill(suffix);
  await expect(page.getByRole("row").filter({ hasText: `E2E admin PG ${suffix}` })).toContainText("PostgreSQL");
  await expect(page.getByRole("row").filter({ hasText: `E2E admin SSH ${suffix}` })).toContainText("SSH");
  await expect(page.getByRole("row").filter({ hasText: `E2E admin HTTP ${suffix}` })).toContainText("HTTP");
  await expect(page.getByRole("row").filter({ hasText: `E2E admin SMTP ${suffix}` })).toContainText("SMTP");
  await setTheme(page, "light");
  await maybeShot(page, "connections-unified-light");
  await setTheme(page, "dark");
  await maybeShot(page, "connections-unified-dark");
  await setTheme(page, "light");

  await page.getByTestId("connections-filter-bar").getByLabel("Type filter").click();
  await page.getByTestId("facet-popover").getByRole("button", { name: "Clear", exact: true }).click();
  await page.locator('[role="option"][data-value="smtp"]').click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: `E2E admin SMTP ${suffix}` })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `E2E admin PG ${suffix}` })).toHaveCount(0);

  await page.goto("/connections?tab=data-sources");
  await expect(page).toHaveURL(/\/connections\?tab=sources$/);
  await expect(page.getByTestId("connections-filter-bar").getByLabel("Type filter")).toContainText("Data sources");
});
