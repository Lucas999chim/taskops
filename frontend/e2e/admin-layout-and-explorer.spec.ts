import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

test("admin tabs share one header baseline, one layout layer, and viewport-safe actions", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto("/admin?tab=users");

  const tabs = [
    { tab: "Users", heading: "Users directory", action: "+ Add user" },
    { tab: "Teams", heading: "Teams", action: "+ Create team" },
    { tab: "Roles", heading: "System and custom roles", action: "+ Create role" },
    { tab: "API Clients", heading: "API clients", action: "+ Create service account" },
    { tab: "Plugins", heading: "Custom operator plugins", action: "Reload plugins" },
    { tab: "Audit Log", heading: "Audit Log", action: "Refresh" },
    { tab: "API Docs", heading: "API Docs Public Visibility", action: "Open API Reference" },
    { tab: "Appearance", heading: "Appearance" },
    { tab: "Folders", heading: "Folders", action: "+ Create folder" },
    { tab: "System Health", heading: "System Health" },
  ];

  let baselineTop: number | null = null;
  let baselineHeight: number | null = null;

  for (const { tab, heading, action } of tabs) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    const header = page.locator('[data-admin-tab-header]:visible');
    await expect(header).toHaveCount(1);
    await expect(header.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(page.locator("[data-admin-tab-layout]:visible")).toHaveCount(1);
    await expect(
      page.locator("[data-admin-tab-layout]:visible [data-admin-tab-layout]"),
    ).toHaveCount(0);

    const box = await header.boundingBox();
    expect(box).not.toBeNull();
    if (baselineTop === null) {
      baselineTop = box!.y;
      baselineHeight = box!.height;
    } else {
      expect(Math.abs(box!.y - baselineTop)).toBeLessThanOrEqual(1);
      expect(Math.abs(box!.height - baselineHeight!)).toBeLessThanOrEqual(1);
    }

    if (action) {
      const button = header.getByRole("button", { name: action, exact: true }).or(
        header.getByRole("link", { name: action, exact: true }),
      );
      await expect(button).toBeVisible();
      const titleBox = await header.getByRole("heading", { name: heading, exact: true }).boundingBox();
      const actionBox = await button.boundingBox();
      expect(titleBox).not.toBeNull();
      expect(actionBox).not.toBeNull();
      expect(actionBox!.x).toBeGreaterThan(titleBox!.x + 40);
      expect(actionBox!.height).toBeLessThanOrEqual(40);
    }
  }

  // Narrow desktop: the header action stays on one line and inside the viewport.
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.getByRole("tab", { name: "Roles", exact: true }).click();
  const header = page.locator('[data-admin-tab-header]:visible');
  const action = header.getByRole("button", { name: "+ Create role", exact: true });
  await expect(action).toBeVisible();
  const titleBox = await header.getByRole("heading", { name: "System and custom roles" }).boundingBox();
  const actionBox = await action.boundingBox();
  expect(titleBox).not.toBeNull();
  expect(actionBox).not.toBeNull();
  expect(actionBox!.height).toBeLessThanOrEqual(40);
  expect(actionBox!.x + actionBox!.width).toBeLessThanOrEqual(1024);
  expect(Math.abs(actionBox!.y - titleBox!.y)).toBeLessThanOrEqual(12);
});

test("add user modal switches modes, clears errors, resets on reopen, and handles 409", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const existingUsername = `e2e-add-existing-${suffix}`;
  const createdUsername = `e2e-add-local-${suffix}`;
  const ldapUsername = `e2e-add-ldap-${suffix}`;

  const existingResponse = await page.request.post("/api/local-users", {
    data: { username: existingUsername, password: "secret123", is_global_admin: false },
  });
  expect(existingResponse.ok()).toBeTruthy();
  const existing = (await existingResponse.json()) as { id: number };

  try {
    await page.goto("/admin?tab=users");
    await expect(page.getByRole("button", { name: "+ Allow LDAP user" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "+ Create local user" })).toHaveCount(0);
    await page.getByRole("button", { name: "+ Add user", exact: true }).click();

    let dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Add user", exact: true })).toBeVisible();
    const toggle = dialog.getByRole("group", { name: "User type" });
    await expect(toggle.getByRole("button", { name: "LDAP user", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(dialog.getByLabel("LDAP username")).toBeVisible();
    await expect(dialog.getByLabel("Local username")).toHaveCount(0);

    await dialog.getByRole("button", { name: "Allow user", exact: true }).click();
    await expect(dialog.getByTestId("add-user-error")).toContainText("Enter an LDAP username");
    await expect(page.locator("[data-toast-container]")).toContainText("Enter an LDAP username");

    await toggle.getByRole("button", { name: "Local user", exact: true }).click();
    await expect(toggle.getByRole("button", { name: "Local user", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(dialog.getByTestId("add-user-error")).toHaveCount(0);
    await expect(page.locator("[data-toast-container]")).not.toContainText(
      "Enter an LDAP username",
    );
    await expect(dialog.getByLabel("LDAP username")).toHaveCount(0);
    await expect(dialog.getByLabel("Local username")).toBeVisible();

    await dialog.getByRole("button", { name: "Create user", exact: true }).click();
    await expect(dialog.getByTestId("add-user-error")).toContainText(
      "Username and a password of at least 6 characters are required",
    );

    await toggle.getByRole("button", { name: "LDAP user", exact: true }).click();
    await expect(dialog.getByTestId("add-user-error")).toHaveCount(0);
    await expect(dialog.getByLabel("LDAP username")).toBeVisible();

    // Closing and reopening restores the default LDAP mode and clears drafts.
    await dialog.getByLabel("LDAP username").fill("discarded-draft");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "+ Add user", exact: true }).click();
    dialog = page.getByRole("dialog");
    await expect(toggle.getByRole("button", { name: "LDAP user", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(dialog.getByLabel("LDAP username")).toHaveValue("");
    await expect(dialog.getByTestId("add-user-error")).toHaveCount(0);

    // Duplicate local username returns 409 and stays visible inline; switching clears it.
    await toggle.getByRole("button", { name: "Local user", exact: true }).click();
    await dialog.getByLabel("Local username").fill(existingUsername);
    await dialog.getByLabel("Local password").fill("secret123");
    const conflictPromise = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/local-users") &&
        response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "Create user", exact: true }).click();
    expect((await conflictPromise).status()).toBe(409);
    await expect(dialog.getByTestId("add-user-error")).toBeVisible();
    await expect(dialog.getByTestId("add-user-error")).not.toBeEmpty();
    const conflictMessage = (await dialog.getByTestId("add-user-error").innerText()).trim();
    expect(conflictMessage.length).toBeGreaterThan(0);
    await expect(page.locator("[data-toast-container]")).toContainText(conflictMessage);

    await toggle.getByRole("button", { name: "LDAP user", exact: true }).click();
    await expect(dialog.getByTestId("add-user-error")).toHaveCount(0);
    await expect(page.locator("[data-toast-container]")).not.toContainText(conflictMessage);
    await toggle.getByRole("button", { name: "Local user", exact: true }).click();
    await expect(dialog.getByTestId("add-user-error")).toHaveCount(0);

    await dialog.getByLabel("Local username").fill(createdUsername);
    await dialog.getByLabel("Local password").fill("secret123");
    await dialog.getByRole("button", { name: "Create user", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.getByLabel("Search users").fill(createdUsername);
    await expect(page.getByRole("row").filter({ hasText: createdUsername })).toBeVisible();

    await page.getByLabel("Search users").fill("");
    await page.getByRole("button", { name: "+ Add user", exact: true }).click();
    dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "LDAP user", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await dialog.getByLabel("LDAP username").fill(ldapUsername);
    await dialog.getByRole("button", { name: "Allow user", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.getByLabel("Search users").fill(ldapUsername);
    const pendingRow = page.getByRole("row").filter({ hasText: ldapUsername });
    await expect(pendingRow).toBeVisible();
    await expect(pendingRow).toContainText("Pending");
  } finally {
    await page.request.delete(`/api/local-users/${existing.id}`).catch(() => undefined);
    const usersResponse = await page.request.get("/api/users").catch(() => null);
    if (usersResponse?.ok()) {
      const users = (await usersResponse.json()) as Array<{
        username: string;
        local_user_id: number | null;
        whitelist_entry_id?: number | null;
      }>;
      const created = users.find((row) => row.username === createdUsername);
      if (created?.local_user_id) {
        await page.request.delete(`/api/local-users/${created.local_user_id}`).catch(() => undefined);
      }
      const ldap = users.find((row) => row.username === ldapUsername);
      if (ldap?.whitelist_entry_id) {
        await page.request
          .delete(`/api/login-whitelist/${ldap.whitelist_entry_id}`)
          .catch(() => undefined);
      }
    }
  }
});

test("tasks explorer uses clean SaaS sizing, soft-blue active pills, truncation, and collapse", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const longTaskName = `Explorer long task ${suffix} ${"department-".repeat(6)}operator`;
  const folderName = `Explorer folder ${suffix}`;
  const taskResponse = await page.request.post("/api/dags", { data: { name: longTaskName } });
  expect(taskResponse.ok()).toBeTruthy();
  const task = (await taskResponse.json()) as { id: number };
  const folderResponse = await page.request.post("/api/folders", { data: { name: folderName } });
  expect(folderResponse.ok()).toBeTruthy();
  const folder = (await folderResponse.json()) as { id: number };

  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/tasks");
    const explorer = page.locator('aside[aria-label="Task explorer"]');
    await expect(explorer).toBeVisible();

    const newButton = page.getByTestId("explorer-new-menu-trigger");
    await expect(newButton).toBeVisible();
    const newBox = await newButton.boundingBox();
    expect(newBox).not.toBeNull();
    expect(newBox!.height).toBeGreaterThanOrEqual(32);

    const search = explorer.getByLabel("Filter tasks");
    const searchBox = await search.boundingBox();
    expect(searchBox).not.toBeNull();
    expect(searchBox!.height).toBeGreaterThanOrEqual(32);
    const searchStyle = await search.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        borderTopWidth: parseFloat(style.borderTopWidth),
        borderColor: style.borderTopColor,
        backgroundColor: style.backgroundColor,
        fontSize: parseFloat(style.fontSize),
      };
    });
    expect(searchStyle.borderTopWidth).toBeGreaterThanOrEqual(1);
    expect(searchStyle.borderColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(searchStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(searchStyle.fontSize).toBeGreaterThanOrEqual(13);

    await search.fill(suffix);
    const taskLink = explorer.getByRole("link", { name: longTaskName, exact: true });
    await expect(taskLink).toBeVisible();
    const taskStyle = await taskLink.evaluate((element) => ({
      fontSize: parseFloat(getComputedStyle(element).fontSize),
    }));
    expect(taskStyle.fontSize).toBeGreaterThanOrEqual(13);
    const truncatingName = taskLink.locator("span.truncate").first();
    const truncation = await truncatingName.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        overflow: style.overflow,
        textOverflow: style.textOverflow,
        whiteSpace: style.whiteSpace,
        clipped: element.scrollWidth > element.clientWidth,
      };
    });
    expect(truncation.overflow).toBe("hidden");
    expect(truncation.textOverflow).toBe("ellipsis");
    expect(truncation.whiteSpace).toBe("nowrap");
    expect(truncation.clipped).toBe(true);

    await taskLink.click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}`));
    await expect(taskLink).toHaveAttribute("aria-current", "page");
    const activeTask = await taskLink.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        backgroundColor: style.backgroundColor,
        fontSize: parseFloat(style.fontSize),
      };
    });
    expect(activeTask.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(activeTask.fontSize).toBeGreaterThanOrEqual(13);

    await page.goto(`/tasks?folder=${folder.id}`);
    const folderExplorer = page.locator('aside[aria-label="Task explorer"]');
    await expect(folderExplorer).toBeVisible();
    const activeFolderRow = folderExplorer.locator('[data-active="true"]');
    await expect(activeFolderRow).toContainText(folderName);
    const activeFolder = await activeFolderRow.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        backgroundColor: style.backgroundColor,
        fontSize: parseFloat(style.fontSize),
      };
    });
    expect(activeFolder.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(activeFolder.fontSize).toBeGreaterThanOrEqual(13);

    const minimumTextSize = await folderExplorer.evaluate((element) => {
      const sizes = Array.from(element.querySelectorAll("*"))
        .filter(
          (node) =>
            node.children.length === 0 &&
            (node.textContent ?? "").trim().length > 0 &&
            getComputedStyle(node).display !== "none",
        )
        .map((node) => parseFloat(getComputedStyle(node).fontSize));
      return Math.min(...sizes);
    });
    expect(minimumTextSize).toBeGreaterThanOrEqual(11);

    await folderExplorer
      .getByRole("button", { name: "Collapse explorer", exact: true })
      .click();
    await expect(page.getByRole("button", { name: "Expand explorer" })).toBeVisible();
    await expect(folderExplorer).toHaveCount(0);
    await page.getByRole("button", { name: "Expand explorer" }).click();
    await expect(folderExplorer).toBeVisible();
  } finally {
    await page.request.delete(`/api/dags/${task.id}`).catch(() => undefined);
    await page.request.delete(`/api/folders/${folder.id}`).catch(() => undefined);
  }
});
