import { expect, test, type Locator, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function boxesOverlap(
  first: { x: number; y: number; width: number; height: number },
  second: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    first.x < second.x + second.width &&
    first.x + first.width > second.x &&
    first.y < second.y + second.height &&
    first.y + first.height > second.y
  );
}

function twoStepDefinition() {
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
        config: { command: "echo hello" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

test("edge delete button, undo, and the 2-tab operator inspector", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 studio ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeEnabled();
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  // The custom edge reveals an inline × on hover.
  await page.locator(".react-flow__edge").first().hover({ force: true });
  const deleteEdge = page.getByRole("button", { name: "Delete connection start to n2" });
  await expect(deleteEdge).toBeVisible();
  await deleteEdge.click();
  await expect(page.locator(".react-flow__edge")).toHaveCount(0);
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  // Undo restores the deleted connection.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  // Selecting the operator opens the inspector with Config and Advanced tabs.
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await expect(page.getByRole("tab", { name: "Config" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Advanced" })).toBeVisible();
  await expect(page.getByText("Node label")).toBeVisible();

  await page.getByRole("tab", { name: "Advanced" }).click();
  await expect(page.getByText("Timeout (seconds)")).toBeVisible();
  await expect(page.getByText("Retries", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Share output with downstream nodes (XCom)"),
  ).toBeVisible();
  await expect(page.getByText("Delete node")).toBeVisible();
});

test("auto-layout then add still supports quick-add from a source handle", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 quick add ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);

  // Regression: after Auto-layout and a new node, the source handle must still
  // start a connection instead of dragging the node body.
  await page.getByRole("button", { name: "Auto-layout" }).click();
  await page.waitForTimeout(800);
  await page
    .getByTestId("operator-palette")
    .getByRole("button", { name: "Bash", exact: true })
    .click();
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await page.waitForTimeout(600);

  const source = page
    .locator('.react-flow__node[data-id="n2"]')
    .locator(".react-flow__handle.source");
  const handle = await source.boundingBox();
  const canvas = await page.locator(".react-flow__pane").boundingBox();
  expect(handle).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (!handle || !canvas) return;

  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.waitForTimeout(120);
  await page.mouse.down();
  await page.waitForTimeout(120);
  await page.mouse.move(canvas.x + canvas.width * 0.55, canvas.y + canvas.height * 0.75, {
    steps: 12,
  });
  await page.mouse.up();

  await expect(page.getByRole("menu", { name: "Quick add operator" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Python", exact: true }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
});

test("left operator palette adds nodes, collapses, and keyboard shortcuts fit and quick-add", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E palette ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  const palette = page.getByTestId("operator-palette");
  await expect(palette).toBeVisible();
  await expect(palette.getByRole("button", { name: "Bash" })).toBeEnabled();
  await expect(palette.getByText("Database")).toBeVisible();
  await expect(page.locator(".react-flow__node")).toHaveCount(2);

  // Click-to-add from the palette.
  await palette.getByRole("button", { name: "Python", exact: true }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(3);

  // Drag-and-drop from the palette lands a node on the canvas.
  const beforeDrag = await page.locator(".react-flow__node").count();
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await palette.getByRole("button", { name: "SSH Command" }).dispatchEvent("dragstart", { dataTransfer });
  const frame = page.locator(".design-canvas__frame");
  const frameBox = await frame.boundingBox();
  expect(frameBox).not.toBeNull();
  if (frameBox) {
    const dropPoint = {
      clientX: frameBox.x + frameBox.width * 0.65,
      clientY: frameBox.y + frameBox.height * 0.7,
    };
    await frame.dispatchEvent("dragover", { dataTransfer, ...dropPoint });
    await frame.dispatchEvent("drop", { dataTransfer, ...dropPoint });
  }
  await expect(page.locator(".react-flow__node")).toHaveCount(beforeDrag + 1);

  // The palette collapses to a slim rail and expands again.
  const toggle = palette.locator(".operator-palette__toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Expand operator palette" })).toBeVisible();
  await expect(palette.getByText("Code", { exact: true })).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(palette.getByText("Code", { exact: true })).toBeVisible();

  // F fits the view after the canvas has been zoomed in.
  await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  const viewport = page.locator(".react-flow__viewport");
  const beforeFit = await viewport.getAttribute("style");
  await page.keyboard.press("f");
  await expect.poll(() => viewport.getAttribute("style")).not.toBe(beforeFit);

  // N opens the node picker at the canvas center.
  await page.keyboard.press("n");
  await expect(page.getByRole("menu", { name: "Quick add operator" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Bash" }).click();
  await expect(page.locator(".react-flow__node")).toHaveCount(5);
});

test("older published versions open read-only with a restore action", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 version ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const first = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: twoStepDefinition() },
  });
  expect(first.status()).toBe(201);
  const firstBody = (await first.json()) as { id: number; version: number };

  const secondDefinition = twoStepDefinition();
  secondDefinition.nodes[1].config = { command: "echo v2" };
  const second = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: secondDefinition },
  });
  expect(second.status()).toBe(201);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.getByText("You are editing")).toBeVisible();
  const versionSelect = page.getByLabel("Version");
  await expect(versionSelect).toBeVisible();
  await chooseSelect(versionSelect, `v${firstBody.version}`);
  await expect(versionSelect).toContainText(`v${firstBody.version}`);

  await expect(page.getByText(`Viewing v${firstBody.version} (Read-only)`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeDisabled();

  await page.getByRole("button", { name: "Run options" }).click();
  await expect(page.getByText("Test Draft (unsaved)")).toBeVisible();
  await expect(page.getByText("Dry Run (no-op)")).toBeVisible();
  await expect(page.getByText(/Run Published v\d+/)).toBeVisible();
});

test("Test this node opens the inline test output drawer below the canvas", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E inline test ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const definition = twoStepDefinition();
  definition.nodes[1].config = { command: "echo hello-inline-drawer" };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await page.getByRole("button", { name: "Test this node" }).click();

  const drawer = page.getByTestId("design-test-console");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("Test output");
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}/design`));
  await expect(drawer.locator(".run-console__log")).toContainText("hello-inline-drawer", {
    timeout: 20_000,
  });
  await expect(drawer.getByText("Succeeded")).toBeVisible({ timeout: 20_000 });

  await drawer.getByRole("tab", { name: "XCom Output" }).click();
  await expect(drawer.locator(".run-console__body")).toContainText(/no XCom/i, {
    timeout: 10_000,
  });

  await drawer.getByRole("button", { name: "Collapse test output" }).click();
  await expect(page.getByRole("button", { name: "Expand test output" })).toBeVisible();
  await expect(drawer.locator(".run-console__body")).toHaveCount(0);

  await page.getByRole("button", { name: "Expand test output" }).click();
  await expect(drawer.locator(".run-console__body")).toBeVisible();

  // The design workspace side panel leaves little room at 1024px. The header
  // wraps so the collapse and close controls stay inside the viewport.
  await page.setViewportSize({ width: 1024, height: 900 });
  const close = drawer.getByRole("button", { name: "Close test output" });
  await expect(close).toBeVisible();
  const box = await close.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(1024);
});

test("a legacy object timeout stays visible and blocks save and publish", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E legacy timeout ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  // A draft saved before timeout validation existed can still hold an object.
  const legacyDefinition = {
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
        display_name: "Legacy bash",
        operator: "bash",
        config: { command: "echo hello", timeout_seconds: { reason: "legacy" } },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
  const expected = "n2: timeout_seconds must be a finite number between 0 and 86400";
  let draftWrites = 0;
  let publishWrites = 0;
  await page.route(new RegExp(`/api/dags/${dagId}/draft$`), async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ definition: legacyDefinition, workdir_root: "/tmp" }),
      });
      return;
    }
    draftWrites += 1;
    await route.continue();
  });
  await page.route(new RegExp(`/api/dags/${dagId}/versions$`), async (route) => {
    if (route.request().method() === "POST") publishWrites += 1;
    await route.continue();
  });

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Legacy bash" }).click();
  await page.getByRole("tab", { name: "Advanced" }).click();
  await expect(page.locator(".inspector-error__raw code")).toHaveText('{"reason":"legacy"}');

  const errors = page.getByRole("status").filter({ hasText: expected });
  async function expectRefused(action: "Save draft" | "Publish version") {
    await page.getByRole("button", { name: action }).click();
    await expect(errors).toHaveCount(1);
    // Dismiss it before the next action so the assertion never depends on two
    // stacked toasts, and so the next click proves the action button itself is
    // reachable at this viewport (a top-right toast used to cover Publish).
    await errors.getByRole("button", { name: "Dismiss" }).click();
    await expect(errors).toHaveCount(0);
  }

  // Both viewports where the toast used to sit on top of the Publish button.
  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: 720 });
    await expectRefused("Save draft");
    expect(draftWrites).toBe(0);
    await expectRefused("Publish version");
    expect(publishWrites).toBe(0);
  }
});

test("narrow viewports keep the canvas toolbar clear and toggle the inspector drawer", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E mobile inspector ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  const toggle = page.getByRole("button", { name: "Inspector", exact: true });
  const inspector = page.locator("#design-inspector");
  const tools: Array<[string, Locator]> = [
    ["Fit view", page.getByRole("button", { name: "Fit view", exact: true })],
    ["Zoom out", page.getByRole("button", { name: "Zoom out", exact: true })],
    ["Reset zoom", page.getByRole("button", { name: "Reset zoom to 100%", exact: true })],
    ["Zoom in", page.getByRole("button", { name: "Zoom in", exact: true })],
    ["Undo", page.getByRole("button", { name: "Undo", exact: true })],
    ["Redo", page.getByRole("button", { name: "Redo", exact: true })],
  ];

  async function expectToolbarUnobstructed(viewport: { width: number; height: number }) {
    const viewportLabel = `${viewport.width}x${viewport.height}`;
    const canvasBox = await page.locator(".design-canvas").boundingBox();
    const toolbar = page.locator(".canvas-toolbar");
    await expect(toolbar).toBeVisible();
    const toolbarBox = await toolbar.boundingBox();
    expect(toolbarBox, `toolbar box at ${viewportLabel}`).not.toBeNull();
    expect(canvasBox, `canvas box at ${viewportLabel}`).not.toBeNull();
    if (!toolbarBox || !canvasBox) return;
    expect(toolbarBox.x, `toolbar left edge at ${viewportLabel}`).toBeGreaterThanOrEqual(
      canvasBox.x - 0.5,
    );
    expect(
      toolbarBox.x + toolbarBox.width,
      `toolbar right edge at ${viewportLabel}`,
    ).toBeLessThanOrEqual(canvasBox.x + canvasBox.width + 0.5);
    expect(toolbarBox.y, `toolbar top edge at ${viewportLabel}`).toBeGreaterThanOrEqual(0);
    expect(
      toolbarBox.y + toolbarBox.height,
      `toolbar bottom edge at ${viewportLabel}`,
    ).toBeLessThanOrEqual(viewport.height);

    for (const [label, tool] of tools) {
      await expect(tool, `${label} should be visible at ${viewportLabel}`).toBeVisible();
      const box = await tool.boundingBox();
      expect(box, `${label} should have a bounding box at ${viewportLabel}`).not.toBeNull();
      if (!box) continue;
      expect(box.x, `${label} left edge at ${viewportLabel}`).toBeGreaterThanOrEqual(0);
      expect(box.y, `${label} top edge at ${viewportLabel}`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${label} right edge at ${viewportLabel}`).toBeLessThanOrEqual(
        viewport.width,
      );
      expect(box.y + box.height, `${label} bottom edge at ${viewportLabel}`).toBeLessThanOrEqual(
        viewport.height,
      );
      const hit = await tool.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const top = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return top === element || element.contains(top);
      });
      expect(hit, `${label} must not be covered at ${viewportLabel}`).toBe(true);
    }
  }

  for (const viewport of [
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
    { width: 360, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(`/tasks/${dagId}/design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);
    await expect(page.locator(".operator-palette__toggle")).toHaveAttribute(
      "aria-expanded",
      viewport.width < 640 ? "false" : "true",
    );

    // Narrow viewports start collapsed and keep every canvas tool visible.
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(inspector).toBeHidden();
    await expectToolbarUnobstructed(viewport);

    // The Inspector toggle opens the bottom sheet and closes it again.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(inspector).toBeVisible();
    await expect(inspector).toContainText("Select a node");
    await inspector.getByRole("button", { name: "Close inspector" }).click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(inspector).toBeHidden();

    // Selecting a node auto-opens the inspector; toggling collapses it and
    // exposes the whole toolbar again.
    await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
    await expect(inspector).toBeVisible();
    await expect(page.getByRole("tab", { name: "Config" })).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(inspector).toBeHidden();
    await expectToolbarUnobstructed(viewport);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(inspector).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(inspector).toBeHidden();
  }
});

test("a visible toast stays clear of Publish, the canvas toolbar and the inspector at every viewport", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E toast clearance ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await page.getByRole("tab", { name: "Advanced" }).click();
  await expect(page.getByText("Retries", { exact: true })).toBeVisible();
  await expect(page.getByText("Environment", { exact: true })).toBeVisible();

  const publishButton = page.getByRole("button", { name: "Publish version" });
  const inspector = page.locator("aside");
  const autoLayoutButton = page.getByRole("button", { name: "Auto-layout" });
  const fitViewButton = page.getByRole("button", { name: "Fit view" });

  async function expectToastClearOf(
    toastBox: { x: number; y: number; width: number; height: number },
    viewport: string,
    targets: Array<[string, Locator]>,
  ) {
    for (const [label, target] of targets) {
      const box = await target.boundingBox();
      expect(box, `${label} should have a bounding box at ${viewport}`).not.toBeNull();
      if (!box) continue;
      expect(
        boxesOverlap(toastBox, box),
        `toast must not cover ${label} at ${viewport}`,
      ).toBe(false);
    }
  }

  async function dismissToasts() {
    const dismiss = page.getByRole("status").getByRole("button", { name: "Dismiss" });
    while ((await dismiss.count()) > 0) await dismiss.first().click();
    await expect(page.getByRole("status")).toHaveCount(0);
  }

  for (const [index, width] of [1280, 1440].entries()) {
    const viewport = `${width}x720`;
    await page.setViewportSize({ width, height: 720 });
    await expect(page.getByRole("status")).toHaveCount(0);
    await page.getByRole("button", { name: "Save draft" }).click();
    const toast = page.getByRole("status").filter({ hasText: "Draft saved" });
    await expect(toast).toBeVisible();

    const toastBox = await toast.boundingBox();
    expect(toastBox).not.toBeNull();
    if (!toastBox) return;
    // The toast must not cover the top Publish button, the lower inspector or
    // the canvas bottom toolbar at either desktop width.
    await expectToastClearOf(toastBox, viewport, [
      ["Publish version", publishButton],
      ["inspector", inspector],
      ["Fit view", fitViewButton],
      ["Auto-layout", autoLayoutButton],
    ]);

    // Leave the toast visible and use the toolbar and Publish directly: a
    // covering toast would intercept these clicks instead of completing them.
    await fitViewButton.click();
    await publishButton.click();
    await expect(page.getByText(`Published v${index + 1}`, { exact: true })).toBeVisible();
    const versions = (await (
      await page.request.get(`/api/dags/${dagId}/versions`)
    ).json()) as unknown[];
    expect(versions).toHaveLength(index + 1);
    await dismissToasts();
  }

  // Publish reloads the draft and clears the selection, so select the node at
  // desktop width before checking the narrower inspector viewports.
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await page.getByRole("tab", { name: "Advanced" }).click();

  for (const viewport of [
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ]) {
    const viewportLabel = `${viewport.width}x${viewport.height}`;
    await page.setViewportSize(viewport);
    for (const [label, field] of [
      ["Inspector Retries field", inspector.locator(".inspector-field").filter({ hasText: "Retries" })],
      [
        "Inspector Environment field",
        inspector.locator("section.inspector-block").filter({ hasText: "Environment" }),
      ],
    ] as const) {
      await field.scrollIntoViewIfNeeded();
      await expect(field).toBeVisible();
      await expect(page.getByRole("status")).toHaveCount(0);
      await page.getByRole("button", { name: "Save draft" }).click();
      const toast = page.getByRole("status").filter({ hasText: "Draft saved" });
      await expect(toast).toBeVisible();

      const toastBox = await toast.boundingBox();
      expect(toastBox).not.toBeNull();
      if (!toastBox) return;
      expect(toastBox.x).toBeGreaterThanOrEqual(0);
      expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(viewport.width);
      expect(toastBox.y).toBeGreaterThanOrEqual(0);
      expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(viewport.height);

      await expectToastClearOf(toastBox, viewportLabel, [
        ["Publish version", publishButton],
        ["inspector", inspector],
        ["Fit view", fitViewButton],
        ["Auto-layout", autoLayoutButton],
        [label, field],
      ]);
      await dismissToasts();
    }
  }
});

test("embedded design keeps the canvas toolbar on the first screen and inside the canvas", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E embedded mobile layout ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  async function expectToolbarInside(viewport: { width: number; height: number }, label: string) {
    const canvas = await page.locator(".design-canvas").boundingBox();
    const toolbar = await page.locator(".canvas-toolbar").boundingBox();
    expect(canvas, `canvas box at ${label}`).not.toBeNull();
    expect(toolbar, `toolbar box at ${label}`).not.toBeNull();
    if (!canvas || !toolbar) return;
    await expect(page.locator(".canvas-toolbar")).toBeVisible();
    expect(toolbar.x, `toolbar left edge at ${label}`).toBeGreaterThanOrEqual(canvas.x - 0.5);
    expect(toolbar.x + toolbar.width, `toolbar right edge at ${label}`).toBeLessThanOrEqual(
      canvas.x + canvas.width + 0.5,
    );
    expect(toolbar.y, `toolbar top edge at ${label}`).toBeGreaterThanOrEqual(0);
    expect(toolbar.y + toolbar.height, `toolbar bottom edge at ${label}`).toBeLessThanOrEqual(
      viewport.height,
    );
    expect(toolbar.x, `toolbar left viewport edge at ${label}`).toBeGreaterThanOrEqual(0);
    expect(toolbar.x + toolbar.width, `toolbar right viewport edge at ${label}`).toBeLessThanOrEqual(
      viewport.width,
    );
  }

  // Embedded ?tab=design: phones show the toolbar without scrolling; 768px
  // keeps the 272px toolbar inside the canvas instead of clipping 8px a side.
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 360, height: 800 },
    { width: 768, height: 1024 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(`/tasks/${dagId}?tab=design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2, { timeout: 20_000 });
    await expectToolbarInside(viewport, `${viewport.width}x${viewport.height}`);
    const fitView = page.getByRole("button", { name: "Fit view", exact: true });
    await expect(fitView).toBeVisible();
    const fitBox = await fitView.boundingBox();
    expect(fitBox).not.toBeNull();
    if (fitBox) {
      expect(fitBox.y + fitBox.height).toBeLessThanOrEqual(viewport.height);
      const hit = await fitView.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const top = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return top === element || element.contains(top);
      });
      expect(hit, `Fit view must be clickable at ${viewport.width}x${viewport.height}`).toBe(true);
    }
    const scroller = await page.locator(".task-workspace-pane").evaluate((element) => ({
      top: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    }));
    expect(scroller.top).toBe(0);
    expect(scroller.scrollHeight).toBeLessThanOrEqual(scroller.clientHeight + 1);
  }

  // Standalone design and desktop embedded layouts keep the expanded palette,
  // docked inspector and in-viewport toolbar at 1280x720 and 1440x720.
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1440, height: 720 },
  ]) {
    for (const path of [`/tasks/${dagId}?tab=design`, `/tasks/${dagId}/design`]) {
      await page.setViewportSize(viewport);
      await page.goto(path);
      await expect(page.locator(".react-flow__node")).toHaveCount(2, { timeout: 20_000 });
      const palette = await page.getByTestId("operator-palette").boundingBox();
      expect(palette?.width, `expanded palette at ${viewport.width}x${viewport.height}`).toBe(196);
      await expect(page.locator("#design-inspector")).toBeVisible();
      await expectToolbarInside(viewport, `${path} ${viewport.width}x${viewport.height}`);
    }
  }
});

test("phone design first load paints the palette collapsed without a hydration jump", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E palette hydration ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const samples: number[] = [];
    (window as unknown as { __paletteWidths?: number[] }).__paletteWidths = samples;
    const timer = window.setInterval(() => {
      const palette = document.querySelector('[data-testid="operator-palette"]');
      if (!(palette instanceof HTMLElement)) return;
      if (getComputedStyle(palette).borderTopStyle !== "solid") return;
      samples.push(palette.getBoundingClientRect().width);
      if (samples.length >= 240) window.clearInterval(timer);
    }, 16);
  });
  // Delay JS chunks so the server HTML paints long enough for the sampler to
  // catch an expanded-then-collapsed hydration jump. A canceled prefetch can
  // finish the route while the delay is still pending.
  await page.route("**/_next/static/chunks/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.continue().catch(() => undefined);
  });
  await page.goto(`/tasks/${dagId}/design`);
  const palette = page.getByTestId("operator-palette");
  const toggle = palette.locator(".operator-palette__toggle");
  await expect(page.locator(".react-flow__node")).toHaveCount(2, { timeout: 30_000 });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(palette).toHaveClass(/is-collapsed/);
  await page.waitForTimeout(100);
  await page.unroute("**/_next/static/chunks/**");

  const widths = await page.evaluate(
    () => (window as unknown as { __paletteWidths?: number[] }).__paletteWidths ?? [],
  );
  expect(widths.length).toBeGreaterThanOrEqual(3);
  expect(Math.max(...widths)).toBeLessThanOrEqual(48);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(palette.getByText("Code", { exact: true })).toBeVisible();
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 0).toBeGreaterThan(180);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 0).toBeLessThanOrEqual(48);
});

test("publishing directly with an older draft keeps the latest canvas and syncs the draft", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E publish sync ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const oldDraft = twoStepDefinition();
  oldDraft.nodes[1].config = { command: "echo old-draft" };
  const saved = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: oldDraft },
  });
  expect(saved.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  const labelField = page
    .locator("#design-inspector .inspector-field")
    .filter({ hasText: "Node label" })
    .locator("input");
  await labelField.fill("Bash latest");
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.getByRole("button", { name: "Publish version" }).click();
  await expect(page.getByText("Published v1", { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".react-flow__node").filter({ hasText: "Bash latest" })).toHaveCount(1);
  await expect(page.locator(".design-page-header").getByText("Unsaved")).toHaveCount(0);

  const draft = (await (await page.request.get(`/api/dags/${dagId}/draft`)).json()) as {
    definition: { nodes: Array<{ id: string; display_name?: string; config?: { command?: string } }> };
  };
  const versions = (await (
    await page.request.get(`/api/dags/${dagId}/versions`)
  ).json()) as Array<{ definition: typeof draft.definition }>;
  expect(draft.definition).toEqual(versions[0].definition);
  const publishedNode = draft.definition.nodes.find((node) => node.id === "n2");
  expect(publishedNode?.display_name).toBe("Bash latest");
  expect(publishedNode?.config?.command).toBe("echo old-draft");

  await page.reload();
  await expect(page.locator(".react-flow__node").filter({ hasText: "Bash latest" })).toHaveCount(1);
});

test("undo batches parameter edits by 400ms and keeps earlier batches", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E undo batches ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const saved = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(saved.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  const inspector = page.locator("#design-inspector");
  const label = inspector
    .locator(".inspector-field")
    .filter({ hasText: "Node label" })
    .locator("input");
  const description = inspector
    .locator(".inspector-field")
    .filter({ hasText: "Description" })
    .locator("textarea");

  await label.fill("First rename");
  await page.waitForTimeout(650);
  await description.fill("Second note");
  await page.keyboard.press("Control+z");
  await expect(description).toHaveValue("");
  await expect(label).toHaveValue("First rename");

  await page.keyboard.press("Control+z");
  await expect(label).toHaveValue("Bash");
  await page.keyboard.press("Control+Shift+z");
  await expect(label).toHaveValue("First rename");
});

test("copy and paste keeps a non-default trigger rule on the pasted node", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E paste trigger ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = twoStepDefinition();
  const withRule = {
    ...definition,
    nodes: definition.nodes.map((node, index) =>
      index === 1 ? { ...node, trigger_rule: "all_done" } : node,
    ),
  };
  const saved = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: withRule },
  });
  expect(saved.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  await expect(page.getByLabel("Trigger rule")).toContainText("All upstream finished");
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await expect(page.getByLabel("Trigger rule")).toContainText("All upstream finished");

  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/dags/${dagId}/draft`);
      if (!response.ok()) return null;
      const body = (await response.json()) as {
        definition: { nodes: Array<{ id: string; trigger_rule?: string }> };
      };
      const pasted = body.definition.nodes.find((node) => node.id === "n3");
      return pasted?.trigger_rule ?? null;
    })
    .toBe("all_done");
});
