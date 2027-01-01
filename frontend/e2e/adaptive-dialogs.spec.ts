import { expect, test, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

type Viewport = { width: number; height: number };

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function simpleDefinition() {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 120 },
      },
      {
        id: "n2",
        display_name: "Bash",
        operator: "bash",
        config: { command: "echo adaptive" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

async function createTask(page: Page, name: string): Promise<number> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 1 },
  });
  expect(created.status(), await created.text()).toBe(201);
  return (await created.json()).id as number;
}

async function settleDialog(dialog: Locator) {
  await dialog.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations()
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
}

async function expectBoxInsideViewport(
  locator: Locator,
  viewport: Viewport,
  { margin = 0, label = "element" }: { margin?: number; label?: string } = {},
) {
  const box = await locator.boundingBox();
  expect(box, `${label} should be rendered`).not.toBeNull();
  const measured = box!;
  expect(measured.x, `${label} left edge`).toBeGreaterThanOrEqual(margin - 1);
  expect(measured.y, `${label} top edge`).toBeGreaterThanOrEqual(-1);
  expect(measured.x + measured.width, `${label} right edge`).toBeLessThanOrEqual(
    viewport.width - margin + 1,
  );
  expect(measured.y + measured.height, `${label} bottom edge`).toBeLessThanOrEqual(
    viewport.height + 1,
  );
  return measured;
}

async function expectNoHorizontalClipping(locator: Locator, label: string) {
  const overflow = await locator.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(
    overflow.scrollWidth,
    `${label} should not overflow horizontally (${overflow.scrollWidth} > ${overflow.clientWidth})`,
  ).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

test("DesignLeaveGuard keeps all four actions inside the viewport at desktop and phone widths", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const dagId = await createTask(page, `E2E leave guard layout ${Date.now()}`);
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: simpleDefinition() },
  });
  expect(draft.status(), await draft.text()).toBe(200);
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: simpleDefinition() },
  });
  expect(version.status(), await version.text()).toBe(201);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/tasks/${dagId}?tab=design`);
  const palette = page.getByTestId("operator-palette");
  await expect(palette.getByRole("button", { name: "Bash", exact: true })).toBeEnabled({
    timeout: 20_000,
  });
  await palette.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  const viewports: Viewport[] = [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
    { width: 375, height: 812 },
  ];
  const actionNames = ["Discard & leave", "Publish & leave", "Save draft & leave", "Stay"];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.getByRole("tab", { name: "Run" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Leave this page?" })).toBeVisible();
    await settleDialog(dialog);

    const dialogBox = await expectBoxInsideViewport(dialog, viewport, {
      margin: 15,
      label: `leave guard at ${viewport.width}x${viewport.height}`,
    });
    expect(dialogBox.height).toBeLessThanOrEqual(viewport.height * 0.9 + 1);
    await expectNoHorizontalClipping(dialog, `leave guard at ${viewport.width}x${viewport.height}`);

    const boxes: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (const name of actionNames) {
      const button = dialog.getByRole("button", { name, exact: true });
      await expect(button).toBeVisible();
      await expect(button).toBeEnabled();
      const box = await expectBoxInsideViewport(button, viewport, {
        margin: 15,
        label: `${name} at ${viewport.width}x${viewport.height}`,
      });
      expect(box.x, `${name} inside dialog left`).toBeGreaterThanOrEqual(dialogBox.x - 1);
      expect(box.x + box.width, `${name} inside dialog right`).toBeLessThanOrEqual(
        dialogBox.x + dialogBox.width + 1,
      );
      expect(box.y, `${name} inside dialog top`).toBeGreaterThanOrEqual(dialogBox.y - 1);
      expect(box.y + box.height, `${name} inside dialog bottom`).toBeLessThanOrEqual(
        dialogBox.y + dialogBox.height + 1,
      );
      await expectNoHorizontalClipping(
        button,
        `${name} at ${viewport.width}x${viewport.height}`,
      );
      boxes.push(box);
    }

    if (viewport.width >= 1024) {
      const firstRow = boxes[0]!.y;
      for (const [index, box] of boxes.entries()) {
        expect(
          Math.abs(box.y - firstRow),
          `${actionNames[index]} should share one row at ${viewport.width}px`,
        ).toBeLessThanOrEqual(1);
      }
    }

    await dialog.getByRole("button", { name: "Stay", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  }
});

test("TaskAccessDialog scrolls a long ACL list and keeps its footer actions visible", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const dagId = await createTask(page, `E2E access modal layout ${suffix}`);
  const rolesResponse = await page.request.get("/api/roles");
  expect(rolesResponse.ok(), await rolesResponse.text()).toBeTruthy();
  const roles = (await rolesResponse.json()) as Array<{ id: number; name: string }>;
  const viewerRole = roles.find((role) => role.name === "Viewer");
  expect(viewerRole).toBeTruthy();
  const subjects = Array.from(
    { length: 18 },
    (_, index) => `e2e-acl-bulk-${suffix}-${String(index).padStart(2, "0")}`,
  );
  const acl = await page.request.put(`/api/dags/${dagId}/acls`, {
    data: {
      entries: subjects.map((subject) => ({
        subject_type: "user",
        subject_id: subject,
        role_id: viewerRole!.id,
      })),
    },
  });
  expect(acl.status(), await acl.text()).toBe(200);

  const viewports: Viewport[] = [
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
    { width: 375, height: 812 },
  ];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto(`/tasks/${dagId}`);
    await page.getByRole("button", { name: "Access", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Task access" })).toBeVisible();
    await expect(dialog.getByText(subjects[0]!, { exact: true })).toBeAttached();
    await expect(dialog.getByText(subjects[subjects.length - 1]!, { exact: true })).toBeAttached();
    await settleDialog(dialog);

    const dialogBox = await expectBoxInsideViewport(dialog, viewport, {
      margin: 15,
      label: `access dialog at ${viewport.width}x${viewport.height}`,
    });
    expect(dialogBox.height).toBeLessThanOrEqual(viewport.height * 0.9 + 1);
    await expectNoHorizontalClipping(
      dialog,
      `access dialog at ${viewport.width}x${viewport.height}`,
    );

    const body = dialog.locator('[data-slot="dialog-body"]');
    await expect(body).toBeVisible();
    const list = dialog.getByTestId("access-entry-list");
    await expect(list).toBeVisible();
    const listBox = await list.boundingBox();
    expect(listBox?.height ?? 0).toBeLessThanOrEqual(296);
    const scroll = await list.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(scroll.scrollHeight, `ACL list should scroll at ${viewport.width}px`).toBeGreaterThan(
      scroll.clientHeight,
    );
    expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth + 1);

    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    const save = dialog.getByRole("button", { name: "Save access", exact: true });
    await expect(cancel).toBeVisible();
    await expect(save).toBeVisible();
    const cancelBefore = await expectBoxInsideViewport(cancel, viewport, {
      margin: 15,
      label: `Cancel at ${viewport.width}x${viewport.height}`,
    });
    await expectBoxInsideViewport(save, viewport, {
      margin: 15,
      label: `Save access at ${viewport.width}x${viewport.height}`,
    });

    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const cancelAfter = await cancel.boundingBox();
    expect(Math.abs((cancelAfter?.y ?? 0) - cancelBefore.y)).toBeLessThanOrEqual(1);
    await expect(cancel).toBeEnabled();
    await expect(save).toBeEnabled();

    if (viewport.width === 1280) {
      await save.click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText("Task access saved")).toBeVisible();
    } else {
      await cancel.click();
      await expect(dialog).toHaveCount(0);
    }
  }
});

test("kit Modal honours the requested width and stays inside narrow viewports", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/admin?tab=plugins");
  await expect(page.getByRole("heading", { name: "Custom operator plugins" })).toBeVisible({
    timeout: 20_000,
  });
  const row = page
    .getByTestId("admin-plugins-loaded")
    .getByRole("row")
    .filter({ hasText: "example_echo" });
  await row.getByRole("button", { name: "View code" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("View code");
  await expect(dialog.getByTestId("plugin-source-code")).toContainText("MANIFEST");
  await settleDialog(dialog);

  const inlineMaxWidth = await dialog.evaluate((element) => element.style.maxWidth);
  expect(inlineMaxWidth).toContain("860px");
  expect(inlineMaxWidth).toContain("100vw");

  const desktop = { width: 1280, height: 800 };
  const desktopBox = await expectBoxInsideViewport(dialog, desktop, {
    margin: 15,
    label: "plugin source modal on desktop",
  });
  expect(desktopBox.width).toBeLessThanOrEqual(860 + 1);
  expect(desktopBox.width).toBeGreaterThan(520);
  expect(desktopBox.height).toBeLessThanOrEqual(desktop.height * 0.9 + 1);
  await expectNoHorizontalClipping(dialog, "plugin source modal on desktop");

  const phone = { width: 375, height: 812 };
  await page.setViewportSize(phone);
  await settleDialog(dialog);
  const phoneBox = await expectBoxInsideViewport(dialog, phone, {
    margin: 15,
    label: "plugin source modal on phone",
  });
  expect(phoneBox.width).toBeLessThanOrEqual(343 + 1);
  expect(phoneBox.height).toBeLessThanOrEqual(phone.height * 0.9 + 1);
  await expectNoHorizontalClipping(dialog, "plugin source modal on phone");
  const close = dialog.getByTestId("plugin-source-close");
  await expect(close).toBeVisible();
  await expectBoxInsideViewport(close, phone, { margin: 15, label: "plugin source close" });
  await close.click();
  await expect(dialog).toHaveCount(0);
});

test("admin form modal and confirm dialog fit the viewport with visible footer actions", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const viewport = { width: 1024, height: 768 };
  await page.setViewportSize(viewport);

  await page.goto("/admin?tab=teams");
  await expect(page.getByRole("heading", { name: "Teams" }).first()).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole("button", { name: /Create team/ }).click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Create team" })).toBeVisible();
  await settleDialog(dialog);
  const formBox = await expectBoxInsideViewport(dialog, viewport, {
    margin: 15,
    label: "admin form modal",
  });
  expect(formBox.height).toBeLessThanOrEqual(viewport.height * 0.9 + 1);
  expect(formBox.width).toBeLessThanOrEqual(672 + 1);
  await expectNoHorizontalClipping(dialog, "admin form modal");
  const dialogStyles = await dialog.evaluate((element) => {
    const style = window.getComputedStyle(element);
    return {
      display: style.display,
      flexDirection: style.flexDirection,
      overflow: style.overflow,
    };
  });
  expect(dialogStyles).toEqual({
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
  });
  const titlePadding = await dialog
    .getByRole("heading", { name: "Create team" })
    .evaluate((element) => window.getComputedStyle(element).paddingRight);
  expect(Number.parseFloat(titlePadding)).toBeGreaterThanOrEqual(32);
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await expect(cancel).toBeVisible();
  await expectBoxInsideViewport(cancel, viewport, { margin: 15, label: "form cancel" });
  await cancel.click();
  await expect(dialog).toHaveCount(0);

  // AuditView's purge confirmation exercises UIProvider modal.confirm.
  await page.goto("/audit");
  await expect(page.getByLabel("Cutoff time")).toBeVisible({ timeout: 20_000 });
  await page.getByLabel("Cutoff time").fill("2020-01-01 00:00");
  await page.getByRole("button", { name: "Purge audit entries" }).click();
  dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Permanently purge audit entries?" }),
  ).toBeVisible();
  await settleDialog(dialog);
  const confirmBox = await expectBoxInsideViewport(dialog, viewport, {
    margin: 15,
    label: "confirm modal",
  });
  expect(confirmBox.height).toBeLessThanOrEqual(viewport.height * 0.9 + 1);
  await expectNoHorizontalClipping(dialog, "confirm modal");
  const confirmCancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const confirmPurge = dialog.getByRole("button", { name: "Purge permanently", exact: true });
  await expect(confirmCancel).toBeVisible();
  await expect(confirmPurge).toBeVisible();
  await expectBoxInsideViewport(confirmPurge, viewport, {
    margin: 15,
    label: "confirm purge button",
  });
  await expect(confirmCancel).toBeEnabled();
  await expect(confirmPurge).toBeEnabled();
  await confirmCancel.click();
  await expect(dialog).toHaveCount(0);

  // TriggerRunModal also uses the adaptive kit Modal and keeps both actions visible.
  const runTaskName = `E2E run modal ${Date.now()}`;
  const runTaskId = await createTask(page, runTaskName);
  const version = await page.request.post(`/api/dags/${runTaskId}/versions`, {
    data: { definition: simpleDefinition() },
  });
  expect(version.status(), await version.text()).toBe(201);
  await page.goto("/");
  await page.getByLabel("Search tasks").fill(runTaskName);
  const runItem = page.locator("li").filter({ hasText: runTaskName }).first();
  await expect(runItem).toBeVisible({ timeout: 20_000 });
  await runItem.getByRole("button", { name: "Run", exact: true }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Choose a version and run" })).toBeVisible();
  await expect(dialog.getByText(/^v\d+ \(Active\)$/).first()).toBeVisible({ timeout: 20_000 });
  await settleDialog(dialog);
  const runBox = await expectBoxInsideViewport(dialog, viewport, {
    margin: 15,
    label: "trigger run modal",
  });
  expect(runBox.height).toBeLessThanOrEqual(viewport.height * 0.9 + 1);
  expect(runBox.width).toBeLessThanOrEqual(672 + 1);
  await expectNoHorizontalClipping(dialog, "trigger run modal");
  const runCancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const runConfirm = dialog.getByRole("button", { name: "Run", exact: true });
  await expect(runCancel).toBeVisible();
  await expect(runConfirm).toBeVisible();
  await expectBoxInsideViewport(runConfirm, viewport, {
    margin: 15,
    label: "trigger run confirm button",
  });
  await runCancel.click();
  await expect(dialog).toHaveCount(0);
});

test("command palette keeps its p-0 layout and fits narrow viewports", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const desktop = { width: 1280, height: 800 };
  await page.setViewportSize(desktop);
  await page.goto("/tasks");
  await page.getByRole("button", { name: "Open command palette" }).click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByPlaceholder("Search pages and actions…")).toBeVisible();
  await settleDialog(dialog);
  const padding = await dialog.evaluate((element) => window.getComputedStyle(element).padding);
  expect(padding).toBe("0px");
  const desktopBox = await expectBoxInsideViewport(dialog, desktop, {
    margin: 15,
    label: "command palette on desktop",
  });
  expect(desktopBox.width).toBeLessThanOrEqual(512 + 1);
  expect(desktopBox.y).toBeLessThan(desktop.height * 0.25);
  await expectNoHorizontalClipping(dialog, "command palette on desktop");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const phone = { width: 375, height: 812 };
  await page.setViewportSize(phone);
  await page.getByRole("button", { name: "Open command palette" }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByPlaceholder("Search pages and actions…")).toBeVisible();
  await settleDialog(dialog);
  const phoneBox = await expectBoxInsideViewport(dialog, phone, {
    margin: 15,
    label: "command palette on phone",
  });
  expect(phoneBox.width).toBeLessThanOrEqual(343 + 1);
  expect(await dialog.evaluate((element) => window.getComputedStyle(element).padding)).toBe(
    "0px",
  );
  await expectNoHorizontalClipping(dialog, "command palette on phone");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("row actions menu and delete confirmation stay usable at 375px", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const phone = { width: 375, height: 812 };
  await page.setViewportSize(phone);
  const folderName = `E2E row actions ${Date.now()}`;
  const created = await page.request.post("/api/folders", { data: { name: folderName } });
  expect(created.status(), await created.text()).toBe(201);

  await page.goto("/admin?tab=folders");
  await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible({ timeout: 20_000 });
  await page.getByLabel("Search folders").fill(folderName);
  const row = page.locator("table tbody tr").filter({ hasText: folderName });
  await expect(row).toBeVisible({ timeout: 20_000 });
  const trigger = row.getByRole("button", { name: `Actions for ${folderName}` });
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();

  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await settleDialog(menu);
  const box = await menu.boundingBox();
  expect(box, "Row actions menu should be rendered").not.toBeNull();
  const rect = {
    left: box!.x,
    right: box!.x + box!.width,
  };
  expect(rect.left, "Row actions menu left edge").toBeGreaterThanOrEqual(12);
  expect(rect.right, "Row actions menu right edge").toBeLessThanOrEqual(363);

  for (const name of ["Access", "Rename", "Delete"] as const) {
    const item = menu.getByRole("menuitem", { name, exact: true });
    await expect(item, `${name} should be visible`).toBeVisible();
    const itemBox = await expectBoxInsideViewport(item, phone, {
      margin: 12,
      label: `Row action ${name}`,
    });
    expect(itemBox.x).toBeGreaterThanOrEqual(rect.left - 1);
    expect(itemBox.x + itemBox.width).toBeLessThanOrEqual(rect.right + 1);
  }

  // Escape closes the menu without triggering anything.
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // Choosing Delete opens a controlled confirmation dialog that survives the closed menu.
  await trigger.click();
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(menu).toHaveCount(0);
  const cancelDialog = page.getByRole("dialog");
  await expect(
    cancelDialog.getByRole("heading", { name: `Delete ${folderName}?` }),
  ).toBeVisible();
  await expect(cancelDialog).toContainText("Only an empty folder can be deleted.");
  await settleDialog(cancelDialog);
  await expectBoxInsideViewport(cancelDialog, phone, {
    margin: 12,
    label: "Delete confirmation dialog",
  });
  await cancelDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(cancelDialog).toHaveCount(0);
  await expect(row).toBeVisible();

  // Confirming in the modal performs the delete.
  await trigger.click();
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Delete", exact: true }).click();
  const confirmDialog = page.getByRole("dialog");
  await expect(confirmDialog).toContainText(`Delete ${folderName}?`);
  await confirmDialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(row).toHaveCount(0, { timeout: 15_000 });
});
