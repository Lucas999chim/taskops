import {
  expect,
  request as playwrightRequest,
  test as base,
  type APIResponse,
  type Locator,
  type Page,
} from "@playwright/test";

const test = base.extend<{ trackCleanup: (url: string) => void }>({
  // Every spec shares one Postgres database. Track fixtures created through the
  // API and remove them after each test so global variables cannot leak into
  // other specs that assert exact visible-variable counts.
  trackCleanup: async ({ page }, provide) => {
    const urls: string[] = [];
    await provide((url) => {
      urls.push(url);
    });
    const failures: string[] = [];
    for (const url of urls.reverse()) {
      let response: APIResponse | null = null;
      try {
        response = await page.request.delete(url);
      } catch (error) {
        failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      // A test may have already removed its fixture through the UI.
      if (response.status() === 404) continue;
      if (!response.ok()) {
        const body = await response.text().catch(() => "");
        failures.push(`${url}: HTTP ${response.status()} ${body}`.trim());
      }
    }
    if (failures.length > 0) {
      const report = `Fixture cleanup failed:\n${failures.join("\n")}`;
      console.error(report);
      throw new Error(report);
    }
  },
});

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function json<T = unknown>(response: APIResponse): Promise<T> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return (response.status() === 204 ? null : await response.json()) as T;
}

async function openMenu(row: Locator, label: string) {
  const trigger = row.getByRole("button", { name: label, exact: true });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const menu = row.page().getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function expectMenuClosed(page: Page, trigger?: Locator) {
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.locator("[data-radix-popper-content-wrapper]")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.body).pointerEvents))
    .not.toBe("none");
  if (trigger) {
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  }
}

async function closeMenuWithEscape(page: Page, trigger?: Locator) {
  await page.keyboard.press("Escape");
  await expectMenuClosed(page, trigger);
  if (trigger) {
    await expect(trigger).toBeFocused();
  }
}

async function expectMenuItems(page: Page, labels: string[]) {
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const items = menu.getByRole("menuitem");
  await expect(items).toHaveCount(labels.length);
  expect(await items.allTextContents()).toEqual(labels);
  return menu;
}

async function expectSingleOverflowTrigger(page: Page, row: Locator, label: string) {
  const actionsCell = row.locator("td").last();
  const buttons = actionsCell.getByRole("button");
  await expect(buttons).toHaveCount(1);
  await expect(actionsCell.getByRole("link")).toHaveCount(0);
  const trigger = actionsCell.getByRole("button", { name: label, exact: true });
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveText("");
  await expect(trigger.locator("svg")).toHaveCount(1);

  const table = row.locator("xpath=ancestor::table[1]");
  const header = table.getByRole("columnheader", { name: "Actions", exact: true });
  await expect(header).toBeVisible();
  const headerBox = await header.boundingBox();
  expect(headerBox, "Actions header box").not.toBeNull();
  expect(headerBox!.width, "Actions column stays narrow").toBeLessThanOrEqual(96);
  return trigger;
}

async function expectDestructiveItemIsLastAndRed(page: Page, label: string) {
  const menu = page.getByRole("menu");
  const items = menu.getByRole("menuitem");
  const names = await items.allTextContents();
  expect(names[names.length - 1]).toBe(label);
  const destructive = items.last();
  await expect(destructive).toHaveAttribute("data-variant", "destructive");
  const hasNormalItems = names.length > 1;
  const separator = menu.locator('[data-slot="row-actions-separator"]');
  await expect(separator).toHaveCount(hasNormalItems ? 1 : 0);
  const [order, color, className] = await destructive.evaluate((element) => {
    const separatorEl = element.parentElement?.querySelector('[data-slot="row-actions-separator"]');
    return [
      separatorEl
        ? Boolean(
            separatorEl.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING,
          )
        : false,
      getComputedStyle(element).color,
      element.className,
    ] as const;
  });
  if (hasNormalItems) {
    expect(order, "divider precedes the destructive item").toBe(true);
  }
  expect(className).toContain("text-destructive");
  const channels = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  expect(channels).toHaveLength(3);
  expect(channels[0], `destructive color ${color} should be red`).toBeGreaterThan(channels[1] + 20);
  expect(channels[0], `destructive color ${color} should be red`).toBeGreaterThan(channels[2] + 20);
}

async function computedTextTransform(locator: Locator) {
  return locator.evaluate((element) => getComputedStyle(element).textTransform);
}

test("table headers, dashboard metrics and group titles use sentence case while badges keep uppercase", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);

  await page.goto("/");
  const totalRuns = page.getByText("Total runs", { exact: true }).first();
  await expect(totalRuns).toBeVisible({ timeout: 20_000 });
  await expect(totalRuns).toHaveText("Total runs");
  expect(await computedTextTransform(totalRuns)).toBe("none");

  const health = page.getByTestId("system-health");
  await expect(health).toContainText("Queue depth");
  const healthLabels = await health
    .locator("dt")
    .evaluateAll((elements) =>
      elements.map((element) => ({
        text: element.textContent ?? "",
        transform: getComputedStyle(element).textTransform,
      })),
    );
  expect(healthLabels.length).toBeGreaterThanOrEqual(4);
  for (const label of healthLabels) {
    expect(label.transform, `${label.text} text-transform`).toBe("none");
    expect(label.text, `${label.text} should not render all caps`).not.toBe(
      label.text.toUpperCase(),
    );
  }

  // Legitimate uppercase stays intact: avatar letter and environment badge.
  const avatar = page.locator("header span.uppercase").first();
  await expect(avatar).toBeVisible();
  expect(await computedTextTransform(avatar)).toBe("uppercase");
  const envBadge = page.getByTestId("environment-badge");
  if ((await envBadge.count()) > 0) {
    expect(((await envBadge.innerText()) ?? "").trim()).toMatch(/^[A-Z0-9 _-]+$/);
  }

  const expectNoUppercaseHeaders = async (label: string) => {
    const headers = page.locator("table th:visible");
    await expect(headers.first(), `${label} table headers`).toBeVisible();
    const rows = await headers.evaluateAll((elements) =>
      elements.map((element) => ({
        text: (element.textContent ?? "").trim(),
        transform: getComputedStyle(element).textTransform,
      })),
    );
    expect(rows.length, `${label} table header count`).toBeGreaterThan(0);
    for (const header of rows) {
      expect(header.transform, `${label} header "${header.text}" text-transform`).toBe("none");
      if (/[a-z]/i.test(header.text)) {
        expect(header.text, `${label} header "${header.text}" should not be all caps`).not.toBe(
          header.text.toUpperCase(),
        );
      }
    }
  };

  await page.goto("/admin?tab=users");
  await expect(page.getByRole("columnheader", { name: "First login" })).toBeVisible({
    timeout: 20_000,
  });
  await expectNoUppercaseHeaders("Admin users");

  await page.getByRole("tab", { name: "Roles" }).click();
  for (const title of ["Tasks", "Runs"]) {
    const groupTitle = page.getByRole("tab", { name: title, exact: true });
    await expect(groupTitle).toBeVisible();
    expect(await computedTextTransform(groupTitle), `${title} permission tab`).toBe("none");
  }
  await expectNoUppercaseHeaders("Admin roles");

  await page.goto("/connections");
  await expect(page.getByRole("columnheader", { name: "Actions" })).toBeVisible({
    timeout: 20_000,
  });
  await expectNoUppercaseHeaders("Connections");

  await page.goto("/variables");
  await expect(page.getByRole("columnheader", { name: "Actions" })).toBeVisible({
    timeout: 20_000,
  });
  await expectNoUppercaseHeaders("Variables");

  await page.goto("/operator-guide");
  const guideEyebrow = page.getByText("Guides", { exact: true }).first();
  await expect(guideEyebrow).toBeVisible({ timeout: 20_000 });
  expect(await computedTextTransform(guideEyebrow)).toBe("none");
  const sectionHeading = page.locator("h3").first();
  await expect(sectionHeading).toBeVisible();
  expect(await computedTextTransform(sectionHeading)).toBe("none");
});

test("all nine tables expose a single overflow menu trigger and the expected actions", async ({
  page,
  trackCleanup,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const username = `e2e-menu-user-${suffix}`;
  const teamName = `E2E menu team ${suffix}`;
  const folderName = `E2E menu folder ${suffix}`;
  const roleName = `E2E menu role ${suffix}`;
  const clientName = `E2E menu client ${suffix}`;
  const ldapUser = `e2e-menu-ldap-${suffix}`;
  const connectionName = `e2e-menu-source-${suffix}`;
  const variableKey = `E2E_MENU_VAR_${suffix.replace(/[^0-9A-Za-z]/g, "_")}`;

  const user = await json<{ id: number }>(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
  trackCleanup(`/api/local-users/${user.id}`);
  const seededTeam = await json<{ id: number }>(
    await page.request.post("/api/teams", { data: { name: teamName } }),
  );
  trackCleanup(`/api/teams/${seededTeam.id}`);
  await json(
    await page.request.post(`/api/teams/${seededTeam.id}/members`, {
      data: { username },
    }),
  );
  const folder = await json<{ id: number }>(
    await page.request.post("/api/folders", { data: { name: folderName } }),
  );
  trackCleanup(`/api/folders/${folder.id}`);
  const role = await json<{ id: number }>(
    await page.request.post("/api/roles", {
      data: { name: roleName, permissions: ["task.view"] },
    }),
  );
  trackCleanup(`/api/roles/${role.id}`);
  const client = await json<{ id: number }>(
    await page.request.post("/api/service-accounts", {
      data: { name: clientName, dag_ids: [] },
    }),
  );
  trackCleanup(`/api/service-accounts/${client.id}`);
  const whitelist = await json<{ id: number }>(
    await page.request.post("/api/login-whitelist", { data: { username: ldapUser } }),
  );
  trackCleanup(`/api/login-whitelist/${whitelist.id}`);
  const connection = await json<{ id: number }>(
    await page.request.post("/api/data-sources", {
      data: {
        name: connectionName,
        jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
        driver: "postgresql",
        username: "orchestrator",
        password: "change-me",
      },
    }),
  );
  trackCleanup(`/api/data-sources/${connection.id}`);
  const variable = await json<{ id: number }>(
    await page.request.post("/api/variables", {
      data: {
        key: variableKey,
        value: "menu-test-value",
        is_secret: false,
        description: "Row actions menu check",
        team_id: null,
      },
    }),
  );
  trackCleanup(`/api/variables/${variable.id}`);

  // 1. Admin -> Users
  await page.goto("/admin?tab=users");
  await page.getByLabel("Search users").fill(username);
  const userRow = page.getByRole("row").filter({ hasText: username });
  await expect(userRow).toBeVisible({ timeout: 20_000 });
  await expectSingleOverflowTrigger(page, userRow, `Actions for ${username}`);
  await openMenu(userRow, `Actions for ${username}`);
  await expectMenuItems(page, ["Reset password", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);
  await expect(page.getByRole("menu")).toHaveCount(0);

  // 2. Admin -> Teams
  await page.getByRole("tab", { name: "Teams" }).click();
  await page.getByLabel("Search teams").fill(teamName);
  const teamRow = page.getByRole("row").filter({ hasText: teamName });
  await expect(teamRow).toBeVisible({ timeout: 20_000 });
  await expect(teamRow.getByRole("button", { name: "Manage members" })).toHaveCount(0);
  await expectSingleOverflowTrigger(page, teamRow, `Actions for ${teamName}`);
  await openMenu(teamRow, `Actions for ${teamName}`);
  await expectMenuItems(page, ["Manage members", "Rename", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);

  // 3. Admin -> Folders
  await page.getByRole("tab", { name: "Folders" }).click();
  await page.getByLabel("Search folders").fill(folderName);
  const folderRow = page.getByRole("row").filter({ hasText: folderName });
  await expect(folderRow).toBeVisible({ timeout: 20_000 });
  await expectSingleOverflowTrigger(page, folderRow, `Actions for ${folderName}`);
  await openMenu(folderRow, `Actions for ${folderName}`);
  await expectMenuItems(page, ["Access", "Rename", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);

  // 4. Admin -> Roles
  await page.getByRole("tab", { name: "Roles" }).click();
  await page.getByLabel("Search roles").fill(roleName);
  const roleRow = page.getByRole("row").filter({ hasText: roleName });
  await expect(roleRow).toBeVisible({ timeout: 20_000 });
  await expectSingleOverflowTrigger(page, roleRow, `Actions for ${roleName}`);
  await openMenu(roleRow, `Actions for ${roleName}`);
  await expectMenuItems(page, ["Save", "View usage", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);

  // 5. Admin -> API Clients
  await page.getByRole("tab", { name: "API Clients" }).click();
  await page.getByLabel("Search service accounts").fill(clientName);
  const clientRow = page.getByRole("row").filter({ hasText: clientName });
  await expect(clientRow).toBeVisible({ timeout: 20_000 });
  const secretsCell = clientRow.locator("td").nth(5);
  await expect(secretsCell).toContainText("1 active");
  await expect(secretsCell.getByRole("button")).toHaveCount(0);
  await expect(secretsCell.getByRole("link")).toHaveCount(0);
  await expect(clientRow.getByText("Manage secrets", { exact: true })).toHaveCount(0);
  await expectSingleOverflowTrigger(page, clientRow, `Actions for ${clientName}`);
  await openMenu(clientRow, `Actions for ${clientName}`);
  await expectMenuItems(page, ["Edit tasks", "Manage secrets", "Add secret", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);

  // 6. Admin -> Users includes pending LDAP allowlist entries.
  await page.getByRole("tab", { name: "Users" }).click();
  await page.getByLabel("Search users").fill(ldapUser);
  const whitelistRow = page.getByRole("row").filter({ hasText: ldapUser });
  await expect(whitelistRow).toBeVisible({ timeout: 20_000 });
  await expectSingleOverflowTrigger(page, whitelistRow, `Actions for ${ldapUser}`);
  await openMenu(whitelistRow, `Actions for ${ldapUser}`);
  await expectMenuItems(page, ["Remove from allowlist"]);
  await expectDestructiveItemIsLastAndRed(page, "Remove from allowlist");
  await closeMenuWithEscape(page);

  // 7. Admin -> Audit Log (the variable creation above produced an audit entry).
  await page.getByRole("tab", { name: "Audit Log" }).click();
  await page.getByLabel("Search audit entries").fill(variableKey);
  const auditRow = page
    .getByRole("row")
    .filter({ hasText: "Variable created" })
    .filter({ hasText: variableKey });
  await expect(auditRow).toBeVisible({ timeout: 20_000 });
  const auditLabel = await auditRow
    .getByRole("button", { name: /^Actions for audit entry \d+$/ })
    .getAttribute("aria-label");
  expect(auditLabel).toMatch(/^Actions for audit entry \d+$/);
  await expectSingleOverflowTrigger(page, auditRow, auditLabel!);
  await auditRow.getByRole("button", { name: auditLabel! }).click();
  await expectMenuItems(page, ["Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);

  // 8. Connections
  await page.goto("/connections");
  await page.getByLabel("Search connections").fill(connectionName);
  const connectionRow = page.getByRole("row").filter({ hasText: connectionName });
  await expect(connectionRow).toBeVisible({ timeout: 20_000 });
  await expectSingleOverflowTrigger(page, connectionRow, `Actions for ${connectionName}`);
  await openMenu(connectionRow, `Actions for ${connectionName}`);
  await expectMenuItems(page, ["Test connection", "Edit", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);

  // 9. Variables
  await page.goto("/variables");
  await page.getByLabel("Search variables").fill(variableKey);
  const variableRow = page.getByRole("row").filter({ hasText: variableKey });
  await expect(variableRow).toBeVisible({ timeout: 20_000 });
  await expectSingleOverflowTrigger(page, variableRow, `Actions for ${variableKey}`);
  await openMenu(variableRow, `Actions for ${variableKey}`);
  await expectMenuItems(page, ["Edit", "Delete"]);
  await expectDestructiveItemIsLastAndRed(page, "Delete");
  await closeMenuWithEscape(page);
});

test("switches keep aria-labels and drop redundant On/Off and role wording", async ({
  page,
  trackCleanup,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const username = `e2e-switch-${suffix}`;
  const clientName = `E2E switch client ${suffix}`;
  const user = await json<{ id: number }>(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
  trackCleanup(`/api/local-users/${user.id}`);
  const client = await json<{ id: number }>(
    await page.request.post("/api/service-accounts", {
      data: { name: clientName, dag_ids: [] },
    }),
  );
  trackCleanup(`/api/service-accounts/${client.id}`);

  await page.goto("/admin?tab=users");
  await page.getByLabel("Search users").fill(username);
  const userRow = page.getByRole("row").filter({ hasText: username });
  await expect(userRow).toBeVisible({ timeout: 20_000 });

  const adminSwitch = userRow.getByRole("switch", { name: `Global admin for ${username}` });
  await expect(adminSwitch).toBeVisible();
  await expect(adminSwitch).toHaveAttribute("aria-checked", "false");
  const enabledSwitch = userRow.getByRole("switch", { name: `Enabled for ${username}` });
  await expect(enabledSwitch).toBeVisible();
  await expect(enabledSwitch).toHaveAttribute("aria-checked", "true");
  const accessCellText = await adminSwitch.evaluate(
    (element) => element.closest("td")?.innerText.trim() ?? "",
  );
  const enabledCellText = await enabledSwitch.evaluate(
    (element) => element.closest("td")?.innerText.trim() ?? "",
  );
  expect(accessCellText, "role switch has no trailing role label").toBe("");
  expect(enabledCellText, "enabled switch has no trailing On/Off text").toBe("");
  const userRowText = await userRow.innerText();
  expect(userRowText).not.toMatch(/\b(On|Off|Standard user)\b/);
  expect(userRowText).not.toContain("Global Admin");

  // Built-in admin keeps the read-only Built-in tag and no admin switch.
  await page.getByLabel("Search users").fill("admin");
  const builtinRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: "admin", exact: true }) });
  await expect(builtinRow).toBeVisible();
  await expect(builtinRow).toContainText("Built-in");
  await expect(builtinRow.getByRole("switch", { name: "Global admin for admin" })).toHaveCount(0);

  await page.getByRole("tab", { name: "API Clients" }).click();
  await page.getByLabel("Search service accounts").fill(clientName);
  const clientRow = page.getByRole("row").filter({ hasText: clientName });
  await expect(clientRow).toBeVisible({ timeout: 20_000 });
  const clientSwitch = clientRow.getByRole("switch", { name: `Enabled for ${clientName}` });
  await expect(clientSwitch).toBeVisible();
  await expect(clientSwitch).toHaveAttribute("aria-checked", "true");
  const clientCellText = await clientSwitch.evaluate(
    (element) => element.closest("td")?.innerText.trim() ?? "",
  );
  expect(clientCellText, "API client switch has no trailing On/Off text").toBe("");
  expect(await clientRow.innerText()).not.toMatch(/\b(On|Off|Enabled|Disabled)\b/);

  // Disabling an API client still asks for confirmation through a controlled modal.
  await clientSwitch.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Disable ${clientName}?` })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(clientSwitch).toHaveAttribute("aria-checked", "true");
});

test("row action menus are portaled, unclipped on the last row and readable in both themes", async ({
  page,
  trackCleanup,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1100, height: 620 });
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const prefix = `E2E_PORTAL_${stamp.replace(/[^0-9A-Za-z]/g, "_")}`;
  for (let index = 1; index <= 8; index += 1) {
    const variable = await json<{ id: number }>(
      await page.request.post("/api/variables", {
        data: {
          key: `${prefix}_${index}`,
          value: `portal-value-${index}`,
          is_secret: false,
          description: "Portal positioning check",
          team_id: null,
        },
      }),
    );
    trackCleanup(`/api/variables/${variable.id}`);
  }

  await page.goto("/variables");
  await page.getByLabel("Search variables").fill(prefix);
  const rows = page.getByRole("row").filter({ hasText: prefix });
  await expect(rows).toHaveCount(8, { timeout: 20_000 });
  const lastRow = rows.last();
  const lastKey = `${prefix}_8`;
  const trigger = lastRow.getByRole("button", { name: `Actions for ${lastKey}` });
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();

  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  // Portaled outside the overflow-hidden table wrapper and its ancestors.
  expect(
    await menu.evaluate((element) => {
      if (element.closest('[data-slot="table-container"]') !== null) return false;
      if (element.closest("table") !== null) return false;
      let ancestor = element.parentElement;
      while (ancestor && ancestor !== document.body) {
        const style = getComputedStyle(ancestor);
        const overflow = `${style.overflow} ${style.overflowX} ${style.overflowY}`;
        if (/(hidden|auto|scroll|clip)/.test(overflow)) return false;
        ancestor = ancestor.parentElement;
      }
      return true;
    }),
  ).toBe(true);

  const viewport = page.viewportSize()!;
  const box = await menu.boundingBox();
  expect(box, "menu bounding box").not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(4);
  expect(box!.y).toBeGreaterThanOrEqual(4);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width - 4);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height - 4);

  const deleteItem = menu.getByRole("menuitem", { name: "Delete", exact: true });
  await expect(deleteItem).toBeVisible();
  const deleteBox = await deleteItem.boundingBox();
  expect(deleteBox).not.toBeNull();
  const hitInsideMenu = await page.evaluate(
    ([x, y, width, height]) => {
      const target = document.elementFromPoint(x + width / 2, y + height / 2);
      return Boolean(target?.closest('[role="menu"]'));
    },
    [deleteBox!.x, deleteBox!.y, deleteBox!.width, deleteBox!.height] as const,
  );
  expect(hitInsideMenu, "last item is not covered or clipped").toBe(true);

  // Escape closes the menu and restores focus/pointer state before reopening.
  await closeMenuWithEscape(page, trigger);

  // Rapid Escape -> reopen cycles must wait for the Radix close transition
  // (menu removed, trigger expanded=false/focused, body pointer-events restored)
  // before the next open, so every reopen is stable.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await trigger.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
    await closeMenuWithEscape(page, trigger);
  }

  // Clicking outside closes the menu without activating an item.
  await trigger.click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
  await page.mouse.click(20, 300);
  await expectMenuClosed(page, trigger);

  // Light and dark themes both paint the menu with a solid, different surface colour.
  await page.getByRole("button", { name: "Light theme" }).click();
  await trigger.click();
  await expect(menu).toBeVisible();
  const lightBackground = await menu.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await closeMenuWithEscape(page);
  await page.getByRole("button", { name: "Dark theme" }).click();
  await trigger.click();
  await expect(menu).toBeVisible();
  const darkMenu = page.getByRole("menu");
  const darkBackground = await darkMenu.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  expect(lightBackground).not.toBe("rgba(0, 0, 0, 0)");
  expect(darkBackground).not.toBe("rgba(0, 0, 0, 0)");
  expect(darkBackground).not.toBe(lightBackground);
  const darkItemColor = await darkMenu
    .getByRole("menuitem", { name: "Edit", exact: true })
    .evaluate((element) => getComputedStyle(element).color);
  expect(darkItemColor).not.toBe("rgba(0, 0, 0, 0)");
  await closeMenuWithEscape(page);
  await page.getByRole("button", { name: "Light theme" }).click();
});

test("row menu CRUD flows keep working for users, teams, roles and the allowlist", async ({
  page,
  trackCleanup,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const username = `e2e-crud-user-${suffix}`;
  const teamName = `E2E crud team ${suffix}`;
  const renamedTeam = `${teamName} renamed`;
  const roleName = `E2E crud role ${suffix}`;
  const ldapUser = `e2e-crud-ldap-${suffix}`;

  const user = await json<{ id: number }>(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
  trackCleanup(`/api/local-users/${user.id}`);
  const team = await json<{ id: number }>(
    await page.request.post("/api/teams", { data: { name: teamName } }),
  );
  trackCleanup(`/api/teams/${team.id}`);
  const role = await json<{ id: number }>(
    await page.request.post("/api/roles", {
      data: { name: roleName, permissions: ["task.view"] },
    }),
  );
  trackCleanup(`/api/roles/${role.id}`);
  const whitelist = await json<{ id: number }>(
    await page.request.post("/api/login-whitelist", { data: { username: ldapUser } }),
  );
  trackCleanup(`/api/login-whitelist/${whitelist.id}`);

  // Users: Reset password through the menu, verify the new password works, then Delete.
  await page.goto("/admin?tab=users");
  await page.getByLabel("Search users").fill(username);
  const userRow = page.getByRole("row").filter({ hasText: username });
  await expect(userRow).toBeVisible({ timeout: 20_000 });
  await openMenu(userRow, `Actions for ${username}`);
  await page.getByRole("menuitem", { name: "Reset password", exact: true }).click();
  const resetDialog = page.getByRole("dialog");
  await expect(
    resetDialog.getByRole("heading", { name: `Reset password for ${username}` }),
  ).toBeVisible();
  await resetDialog.getByLabel("New password").fill("newpass123");
  await resetDialog.getByRole("button", { name: "Reset password", exact: true }).click();
  await expect(resetDialog).toHaveCount(0);
  const other = await playwrightRequest.newContext({
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123",
  });
  try {
    const login = await other.post("/api/auth/login", {
      data: { username, password: "newpass123" },
    });
    expect(login.status(), await login.text()).toBe(200);
  } finally {
    await other.dispose();
  }
  await openMenu(userRow, `Actions for ${username}`);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const deleteUserDialog = page.getByRole("dialog");
  await expect(
    deleteUserDialog.getByRole("heading", { name: `Delete ${username}?` }),
  ).toBeVisible();
  await deleteUserDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(userRow).toHaveCount(0, { timeout: 15_000 });

  // Teams: Rename then Delete through the menu.
  await page.getByRole("tab", { name: "Teams" }).click();
  await page.getByLabel("Search teams").fill(teamName);
  const teamRow = page.getByRole("row").filter({ hasText: teamName });
  await expect(teamRow).toBeVisible({ timeout: 20_000 });
  await openMenu(teamRow, `Actions for ${teamName}`);
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const renameDialog = page.getByRole("dialog");
  await expect(renameDialog.getByRole("heading", { name: "Rename team" })).toBeVisible();
  await renameDialog.getByLabel("Team name").fill(renamedTeam);
  await renameDialog.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(renameDialog).toHaveCount(0);
  const renamedRow = page.getByRole("row").filter({ hasText: renamedTeam });
  await expect(renamedRow).toBeVisible({ timeout: 15_000 });
  await openMenu(renamedRow, `Actions for ${renamedTeam}`);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const deleteTeamDialog = page.getByRole("dialog");
  await expect(
    deleteTeamDialog.getByRole("heading", { name: `Delete ${renamedTeam}?` }),
  ).toBeVisible();
  await deleteTeamDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(renamedRow).toHaveCount(0, { timeout: 15_000 });

  // Roles: Delete a custom role through the menu.
  await page.getByRole("tab", { name: "Roles" }).click();
  await page.getByLabel("Search roles").fill(roleName);
  const roleRow = page.getByRole("row").filter({ hasText: roleName });
  await expect(roleRow).toBeVisible({ timeout: 20_000 });
  await openMenu(roleRow, `Actions for ${roleName}`);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const deleteRoleDialog = page.getByRole("dialog");
  await expect(
    deleteRoleDialog.getByRole("heading", { name: `Delete ${roleName}?` }),
  ).toBeVisible();
  await deleteRoleDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(roleRow).toHaveCount(0, { timeout: 15_000 });

  // Pending LDAP allowlist entry: Remove through the Users menu.
  await page.getByRole("tab", { name: "Users" }).click();
  await page.getByLabel("Search users").fill(ldapUser);
  const whitelistRow = page.getByRole("row").filter({ hasText: ldapUser });
  await expect(whitelistRow).toBeVisible({ timeout: 20_000 });
  await openMenu(whitelistRow, `Actions for ${ldapUser}`);
  await page.getByRole("menuitem", { name: "Remove from allowlist", exact: true }).click();
  const removeDialog = page.getByRole("dialog");
  await expect(
    removeDialog.getByRole("heading", { name: `Remove ${ldapUser} from the allowlist?` }),
  ).toBeVisible();
  await expect(removeDialog).toContainText("will not be able to sign in again");
  await removeDialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(whitelistRow).toHaveCount(0, { timeout: 15_000 });
});

test("row menu CRUD flows keep working for API clients, connections and audit entries", async ({
  page,
  trackCleanup,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const clientName = `E2E crud client ${suffix}`;
  const connectionName = `e2e-crud-source-${suffix}`;
  const variableKey = `E2E_CRUD_AUDIT_${suffix.replace(/[^0-9A-Za-z]/g, "_")}`;

  const client = await json<{ id: number }>(
    await page.request.post("/api/service-accounts", {
      data: { name: clientName, dag_ids: [] },
    }),
  );
  trackCleanup(`/api/service-accounts/${client.id}`);
  const connection = await json<{ id: number }>(
    await page.request.post("/api/data-sources", {
      data: {
        name: connectionName,
        jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
        driver: "postgresql",
        username: "orchestrator",
        password: "change-me",
      },
    }),
  );
  trackCleanup(`/api/data-sources/${connection.id}`);
  const variable = await json<{ id: number }>(
    await page.request.post("/api/variables", {
      data: {
        key: variableKey,
        value: "crud-value",
        is_secret: false,
        description: "Audit delete check",
        team_id: null,
      },
    }),
  );
  trackCleanup(`/api/variables/${variable.id}`);

  // API client: Manage secrets opens from the menu; Delete uses the controlled modal.
  await page.goto("/admin?tab=api");
  await page.getByLabel("Search service accounts").fill(clientName);
  const clientRow = page.getByRole("row").filter({ hasText: clientName });
  await expect(clientRow).toBeVisible({ timeout: 20_000 });
  await openMenu(clientRow, `Actions for ${clientName}`);
  await page.getByRole("menuitem", { name: "Manage secrets", exact: true }).click();
  const secretsDialog = page.getByRole("dialog");
  await expect(
    secretsDialog.getByRole("heading", { name: `Manage secrets · ${clientName}` }),
  ).toBeVisible();
  await secretsDialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(secretsDialog).toHaveCount(0);

  await openMenu(clientRow, `Actions for ${clientName}`);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const deleteClientDialog = page.getByRole("dialog");
  await expect(
    deleteClientDialog.getByRole("heading", { name: `Delete ${clientName}?` }),
  ).toBeVisible();
  await deleteClientDialog.getByRole("button", { name: "Delete client", exact: true }).click();
  await expect(clientRow).toHaveCount(0, { timeout: 15_000 });

  // Connection: Delete opens the existing controlled confirmation and removes the row.
  await page.goto("/connections");
  await page.getByLabel("Search connections").fill(connectionName);
  const connectionRow = page.getByRole("row").filter({ hasText: connectionName });
  await expect(connectionRow).toBeVisible({ timeout: 20_000 });
  await openMenu(connectionRow, `Actions for ${connectionName}`);
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const deleteConnectionDialog = page.getByRole("dialog");
  await expect(
    deleteConnectionDialog.getByRole("heading", { name: `Delete data source “${connectionName}”?` }),
  ).toBeVisible();
  await deleteConnectionDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(connectionRow).toHaveCount(0, { timeout: 15_000 });

  // Audit Log: Delete asks for confirmation and removes the entry.
  await page.goto("/admin?tab=audit");
  await page.getByLabel("Search audit entries").fill(variableKey);
  const auditRow = page
    .getByRole("row")
    .filter({ hasText: "Variable created" })
    .filter({ hasText: variableKey });
  await expect(auditRow).toBeVisible({ timeout: 20_000 });
  await auditRow.getByRole("button", { name: /^Actions for audit entry \d+$/ }).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const deleteAuditDialog = page.getByRole("dialog");
  await expect(
    deleteAuditDialog.getByRole("heading", { name: "Delete this audit entry?" }),
  ).toBeVisible();
  await expect(deleteAuditDialog).toContainText("This cannot be undone");
  await deleteAuditDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(deleteAuditDialog).toHaveCount(0);
  // Refresh after the delete commits so the shared API cannot serve the
  // pre-delete page from the automatic reload.
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(auditRow).toHaveCount(0, { timeout: 15_000 });
});

test("rows without available actions do not render an empty overflow trigger", async ({
  page,
  browser,
  trackCleanup,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const teamAdmin = `e2e-ro-teamadmin-${suffix}`;
  const teamName = `E2E ro team ${suffix}`;
  const globalKey = `E2E_RO_GLOBAL_${suffix.replace(/[^0-9A-Za-z]/g, "_")}`;
  const teamKey = `E2E_RO_TEAM_${suffix.replace(/[^0-9A-Za-z]/g, "_")}`;

  const team = await json<{ id: number }>(
    await page.request.post("/api/teams", { data: { name: teamName } }),
  );
  trackCleanup(`/api/teams/${team.id}`);
  const user = await json<{ id: number }>(
    await page.request.post("/api/local-users", {
      data: { username: teamAdmin, password: "secret123", is_global_admin: false },
    }),
  );
  trackCleanup(`/api/local-users/${user.id}`);
  await json(
    await page.request.post(`/api/teams/${team.id}/members`, {
      data: { username: teamAdmin, is_team_admin: true },
    }),
  );
  const globalVariable = await json<{ id: number }>(
    await page.request.post("/api/variables", {
      data: {
        key: globalKey,
        value: "global-value",
        is_secret: false,
        description: "Global read-only for team admins",
        team_id: null,
      },
    }),
  );
  trackCleanup(`/api/variables/${globalVariable.id}`);
  const teamVariable = await json<{ id: number }>(
    await page.request.post("/api/variables", {
      data: {
        key: teamKey,
        value: "team-value",
        is_secret: false,
        description: "Team-managed variable",
        team_id: team.id,
      },
    }),
  );
  trackCleanup(`/api/variables/${teamVariable.id}`);

  const context = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123",
  });
  const teamPage = await context.newPage();
  try {
    await signIn(teamPage, teamAdmin, "secret123");
    await teamPage.goto("/variables");
    await expect(teamPage.getByRole("heading", { name: "Variables" })).toBeVisible({
      timeout: 20_000,
    });

    await teamPage.getByLabel("Search variables").fill(globalKey);
    const globalRow = teamPage.getByRole("row").filter({ hasText: globalKey });
    await expect(globalRow).toBeVisible();
    await expect(globalRow.getByRole("button")).toHaveCount(0);
    await expect(globalRow.getByText("Read only")).toHaveCount(0);

    await teamPage.getByLabel("Search variables").fill(teamKey);
    const teamRow = teamPage.getByRole("row").filter({ hasText: teamKey });
    await expect(teamRow).toBeVisible();
    await openMenu(teamRow, `Actions for ${teamKey}`);
    await expectMenuItems(teamPage, ["Edit", "Delete"]);
    await closeMenuWithEscape(teamPage);
  } finally {
    await context.close();
  }
});
