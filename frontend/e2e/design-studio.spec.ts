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

async function openQuickAddFromSourceHandle(page: Page) {
  await page.waitForTimeout(150);
  const source = page
    .locator('.react-flow__node[data-id="n2"]')
    .locator(".react-flow__handle.source");
  await expect(source).toBeVisible();
  const handle = await source.boundingBox();
  const canvas = await page.locator(".react-flow__pane").boundingBox();
  expect(handle).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (!handle || !canvas) return;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.waitForTimeout(120);
  await page.mouse.down();
  await page.waitForTimeout(120);
  await page.mouse.move(canvas.x + canvas.width * 0.55, canvas.y + canvas.height * 0.72, {
    steps: 12,
  });
  await page.mouse.up();
  await expect(page.getByRole("menu", { name: "Quick add operator" })).toBeVisible();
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
    page.getByText("Share output (XCom)"),
  ).toHaveCount(0);
  await expect(page.getByTestId("inspector-xcom-hint")).toBeVisible();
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
  await expect(palette.getByText("Database", { exact: true })).toBeVisible();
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
  const collapse = page.getByRole("button", { name: "Collapse operator palette" });
  const expand = page.getByRole("button", { name: "Expand operator palette" });
  await expect(collapse).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toBeHidden();
  await collapse.click();
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(collapse).toBeHidden();
  await expect(palette.getByText("Code", { exact: true })).toBeHidden();
  await expand.click();
  await expect(collapse).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toBeHidden();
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
  await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("You are editing")).toHaveCount(0);
  const versionSelect = page.getByLabel("Version");
  await expect(versionSelect).toBeVisible();
  await chooseSelect(versionSelect, `v${firstBody.version}`);
  await expect(versionSelect).toContainText(`v${firstBody.version}`);

  await expect(page.getByText(`Viewing v${firstBody.version} (Read-only)`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Back to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore to Draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Bash", exact: true })).toBeDisabled();
  // Read-only nodes still show their configuration summary and no edit errors.
  await expect(
    page.getByTestId("operator-node-n2").locator(".operator-node__type"),
  ).toContainText("echo hello");
  await expect(page.locator(".operator-node__validation-badge")).toHaveCount(0);
  const readOnlySearch = page.getByTestId("operator-palette-search");
  await expect(readOnlySearch).toBeEnabled();
  await readOnlySearch.fill("sql");
  await expect(page.getByTestId("operator-palette-item-sql_execute")).toBeDisabled();
  await readOnlySearch.fill("");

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
  await expect(drawer.locator(".attempt-log")).toHaveAttribute("data-variant", "default");
  const drawerBg = await drawer
    .locator(".run-console__log")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  const rgbMatch = drawerBg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  expect(rgbMatch).not.toBeNull();
  expect(Math.min(Number(rgbMatch![1]), Number(rgbMatch![2]), Number(rgbMatch![3]))).toBeGreaterThan(200);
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
  const saveExpected = "n2: timeout_seconds must be a finite number between 0 and 86400";
  const publishExpected = "Legacy bash: Timeout must be a number between 0 and 86400 seconds.";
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

  async function expectRefused(action: "Save draft" | "Publish version", expected: string) {
    const errors = page.getByRole("status").filter({ hasText: expected });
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
    await expectRefused("Save draft", saveExpected);
    expect(draftWrites).toBe(0);
    await expectRefused("Publish version", publishExpected);
    expect(publishWrites).toBe(0);
    await expect(page.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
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
    if (viewport.width < 640) {
      const expandPalette = page.getByRole("button", { name: "Expand operator palette" });
      await expect(expandPalette).toBeVisible();
      await expect(expandPalette).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("button", { name: "Collapse operator palette" })).toBeHidden();
    } else {
      const collapsePalette = page.getByRole("button", { name: "Collapse operator palette" });
      await expect(collapsePalette).toBeVisible();
      await expect(collapsePalette).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("button", { name: "Expand operator palette" })).toBeHidden();
    }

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
    // Wait for the Publish dialog to finish closing: while it is open or
    // animating out, everything behind it is aria-hidden, so role lookups see
    // zero toasts and would skip dismissing the previous "Draft saved" toast.
    await expect(page.getByRole("dialog")).toHaveCount(0);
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
    await page.getByRole("dialog").getByRole("button", { name: /^Publish v\d+$/ }).click();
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
  const expand = page.getByRole("button", { name: "Expand operator palette" });
  const collapse = page.getByRole("button", { name: "Collapse operator palette" });
  await expect(page.locator(".react-flow__node")).toHaveCount(2, { timeout: 30_000 });
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(collapse).toBeHidden();
  await expect(palette).toHaveClass(/is-collapsed/);
  await page.waitForTimeout(100);
  await page.unroute("**/_next/static/chunks/**");

  const widths = await page.evaluate(
    () => (window as unknown as { __paletteWidths?: number[] }).__paletteWidths ?? [],
  );
  expect(widths.length).toBeGreaterThanOrEqual(3);
  expect(Math.max(...widths)).toBeLessThanOrEqual(48);

  await expand.click();
  await expect(collapse).toBeVisible();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(expand).toBeHidden();
  await expect(palette.getByText("Code", { exact: true })).toBeVisible();
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 0).toBeGreaterThan(180);
  await collapse.click();
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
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
  await page.getByRole("dialog").getByRole("button", { name: /^Publish v\d+$/ }).click();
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
  await expect(page.getByLabel("Trigger rule", { exact: true })).toContainText("All upstream finished");
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await expect(page.getByLabel("Trigger rule", { exact: true })).toContainText("All upstream finished");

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

test("operator palette search filters groups, shows descriptions, and adds matching nodes", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E palette search ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  const palette = page.getByTestId("operator-palette");
  const search = palette.getByTestId("operator-palette-search");
  await expect(search).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-sql_execute")).toContainText(
    "Run SQL against a data source.",
  );
  await expect(palette.getByTestId("operator-palette-item-sql_execute")).toHaveAttribute(
    "title",
    "Run SQL against a data source.",
  );

  await search.fill("sql");
  await expect(palette.getByTestId("operator-palette-item-sql_execute")).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-sql_sensor")).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-bash")).toHaveCount(0);
  await expect(palette.getByText("Database", { exact: true })).toBeVisible();
  await expect(palette.getByText("Command", { exact: true })).toHaveCount(0);

  await palette.getByTestId("operator-palette-item-sql_execute").click();
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await expect(page.locator("#design-inspector")).toContainText("SQL Execute");
  await expect(
    page.locator('#design-inspector [data-field="data_source"] .inspector-required'),
  ).toContainText("*");

  await search.fill("sensor");
  await expect(palette.getByTestId("operator-palette-item-http_sensor")).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-sftp_sensor")).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-sql_sensor")).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-python_sensor")).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-bash")).toHaveCount(0);

  await search.fill("spreadsheet");
  await expect(palette.getByTestId("operator-palette-item-sql_export")).toBeVisible();
  await expect(palette.locator(".operator-palette__item")).toHaveCount(1);
  await expect(palette.getByTestId("operator-palette-item-sql_export")).toHaveAttribute(
    "title",
    "Export SQL results to a spreadsheet file.",
  );

  await search.fill("no-such-operator-xyz");
  await expect(palette.getByTestId("operator-palette-empty")).toHaveText(
    "No matching operators",
  );
  await expect(palette.locator(".operator-palette__item")).toHaveCount(0);
  await palette.getByRole("button", { name: "Clear operator search" }).click();
  await expect(search).toHaveValue("");
  await expect(palette.locator(".operator-palette__item").first()).toBeVisible();

  // Dragging a filtered operator still drops a node on the canvas.
  await search.fill("http");
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await palette
    .getByTestId("operator-palette-item-http")
    .dispatchEvent("dragstart", { dataTransfer });
  const frame = page.locator(".design-canvas__frame");
  const frameBox = await frame.boundingBox();
  expect(frameBox).not.toBeNull();
  if (frameBox) {
    const dropPoint = {
      clientX: frameBox.x + frameBox.width * 0.62,
      clientY: frameBox.y + frameBox.height * 0.72,
    };
    await frame.dispatchEvent("dragover", { dataTransfer, ...dropPoint });
    await frame.dispatchEvent("drop", { dataTransfer, ...dropPoint });
  }
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
});

test("quick-add search focuses, navigates with the keyboard, connects nodes, and closes on Escape", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E quick add search ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  const menu = page.getByRole("menu", { name: "Quick add operator" });

  async function openFromHandle() {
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
    await page.mouse.move(canvas.x + canvas.width * 0.55, canvas.y + canvas.height * 0.72, {
      steps: 12,
    });
    await page.mouse.up();
    await expect(menu).toBeVisible();
  }

  // Dragging a source handle opens quick-add with the search input focused.
  await openFromHandle();
  const search = menu.getByTestId("quick-add-search");
  await expect(search).toBeFocused();
  await expect(menu.getByRole("menuitem", { name: "Bash", exact: true })).toContainText(
    "Run a shell command on the worker.",
  );
  await expect(menu.getByRole("menuitem", { name: "SQL Execute", exact: true })).toContainText(
    "Run SQL against a data source.",
  );
  await search.fill("no-such-operator-xyz");
  await expect(menu.getByTestId("quick-add-empty")).toHaveText("No matching operators");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // Typing a keyword and pressing Enter creates a connected node.
  await openFromHandle();
  const handleSearch = menu.getByTestId("quick-add-search");
  await expect(handleSearch).toBeFocused();
  await handleSearch.fill("python sensor");
  await expect(menu.getByRole("menuitem")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".react-flow__node")).toHaveCount(3);
  await expect(page.locator(".react-flow__edge")).toHaveCount(2);
  await expect(page.locator('.react-flow__node[data-id="n3"]')).toContainText("Python Sensor");

  // ArrowDown / ArrowUp pick a different match, and Enter adds it connected.
  await openFromHandle();
  const navSearch = menu.getByTestId("quick-add-search");
  await expect(navSearch).toBeFocused();
  await navSearch.fill("sql");
  await expect(menu.getByRole("menuitem")).toHaveCount(5);
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "SQL Check", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem", { name: "SQL Execute", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await expect(page.locator(".react-flow__edge")).toHaveCount(3);
  await expect(page.locator("#design-inspector")).toContainText("SQL Execute");
});

test("quick-add menu items stay inside the grid at 1280x720 and 1440x900", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E quick add layout ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  async function expectQuickAddFitsGrid() {
    const menu = page.getByRole("menu", { name: "Quick add operator" });
    await expect(menu).toBeVisible();
    await expect
      .poll(async () =>
        menu.evaluate((element) => {
          const grid = element.querySelector<HTMLElement>(".quick-add-menu__grid");
          const items = element.querySelectorAll<HTMLElement>(".quick-add-menu__item");
          if (!grid || items.length === 0) return false;
          const gridRect = grid.getBoundingClientRect();
          const menuRect = element.getBoundingClientRect();
          const itemRects = Array.from(items, (item) => item.getBoundingClientRect());
          return (
            grid.scrollWidth <= grid.clientWidth + 1 &&
            Math.max(...itemRects.map((rect) => rect.right)) <= gridRect.right + 1 &&
            Math.max(...itemRects.map((rect) => rect.right)) <= menuRect.right + 1 &&
            menuRect.right <= window.innerWidth &&
            menuRect.left >= 0
          );
        }),
      )
      .toBe(true);

    const metrics = await menu.evaluate((element) => {
      const grid = element.querySelector<HTMLElement>(".quick-add-menu__grid");
      const items = Array.from(element.querySelectorAll<HTMLElement>(".quick-add-menu__item"));
      const gridRect = grid?.getBoundingClientRect();
      const menuRect = element.getBoundingClientRect();
      const itemRects = items.map((item) => item.getBoundingClientRect());
      return {
        gridClientWidth: grid?.clientWidth ?? 0,
        gridScrollWidth: grid?.scrollWidth ?? 0,
        gridRight: gridRect?.right ?? 0,
        menuRight: menuRect.right,
        maxItemRight: Math.max(...itemRects.map((rect) => rect.right)),
        itemCount: items.length,
      };
    });
    expect(metrics.itemCount).toBeGreaterThan(0);
    expect(metrics.gridScrollWidth).toBeLessThanOrEqual(metrics.gridClientWidth + 1);
    expect(metrics.maxItemRight).toBeLessThanOrEqual(metrics.gridRight + 1);
    expect(metrics.maxItemRight).toBeLessThanOrEqual(metrics.menuRight + 1);
  }

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(`/tasks/${dagId}/design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);
    await openQuickAddFromSourceHandle(page);
    await expectQuickAddFitsGrid();

    const search = page.getByRole("menu", { name: "Quick add operator" }).getByTestId("quick-add-search");
    await search.fill("sql");
    await expect(page.getByRole("menuitem")).toHaveCount(5);
    await expectQuickAddFitsGrid();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu", { name: "Quick add operator" })).toHaveCount(0);
  }
});

test("quick-add keyboard navigation scrolls the active item into view", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E quick add scroll ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await openQuickAddFromSourceHandle(page);
  const menu = page.getByRole("menu", { name: "Quick add operator" });
  const search = menu.getByTestId("quick-add-search");
  await expect(search).toBeFocused();

  const grid = menu.locator(".quick-add-menu__grid");
  const itemCount = await menu.getByRole("menuitem").count();
  expect(itemCount).toBeGreaterThan(10);
  await expect
    .poll(() => grid.evaluate((element) => element.scrollHeight > element.clientHeight))
    .toBe(true);

  async function activeItemFits(expectLast: boolean) {
    const state = await menu.evaluate((element) => {
      const gridElement = element.querySelector<HTMLElement>(".quick-add-menu__grid");
      const active = element.querySelector<HTMLElement>('.quick-add-menu__item[data-active="true"]');
      if (!gridElement || !active) return null;
      const gridRect = gridElement.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      return {
        scrollTop: gridElement.scrollTop,
        activeTop: activeRect.top,
        activeBottom: activeRect.bottom,
        gridTop: gridRect.top,
        gridBottom: gridRect.bottom,
        activeLabel: active.getAttribute("aria-label"),
      };
    });
    expect(state).not.toBeNull();
    if (!state) return;
    expect(state.activeTop).toBeGreaterThanOrEqual(state.gridTop - 1);
    expect(state.activeBottom).toBeLessThanOrEqual(state.gridBottom + 1);
    if (expectLast) {
      expect(state.scrollTop).toBeGreaterThan(0);
      expect(state.activeLabel).toBe(await menu.getByRole("menuitem").last().getAttribute("aria-label"));
    } else {
      expect(state.scrollTop).toBe(0);
      expect(state.activeLabel).toBe(await menu.getByRole("menuitem").first().getAttribute("aria-label"));
    }
  }

  for (let index = 0; index < itemCount - 1; index += 1) {
    await page.keyboard.press("ArrowDown");
  }
  await expect
    .poll(async () => {
      const state = await menu.evaluate((element) => {
        const gridElement = element.querySelector<HTMLElement>(".quick-add-menu__grid");
        const active = element.querySelector<HTMLElement>('.quick-add-menu__item[data-active="true"]');
        if (!gridElement || !active) return false;
        const gridRect = gridElement.getBoundingClientRect();
        const activeRect = active.getBoundingClientRect();
        return (
          gridElement.scrollTop > 0 &&
          activeRect.top >= gridRect.top - 1 &&
          activeRect.bottom <= gridRect.bottom + 1 &&
          active === element.querySelector(".quick-add-menu__item:last-of-type")
        );
      });
      return state;
    })
    .toBe(true);
  await activeItemFits(true);

  // ArrowDown wraps to the first item and scrolls back to the top.
  await page.keyboard.press("ArrowDown");
  await expect
    .poll(() =>
      grid.evaluate((element) => {
        const active = element.querySelector<HTMLElement>('.quick-add-menu__item[data-active="true"]');
        return (
          element.scrollTop === 0 &&
          active === element.querySelector(".quick-add-menu__item:first-of-type")
        );
      }),
    )
    .toBe(true);
  await activeItemFits(false);

  // ArrowUp wraps back to the last item and scrolls it into view.
  await page.keyboard.press("ArrowUp");
  await expect
    .poll(() =>
      grid.evaluate((element) => {
        const active = element.querySelector<HTMLElement>('.quick-add-menu__item[data-active="true"]');
        const gridRect = element.getBoundingClientRect();
        if (!active) return false;
        const activeRect = active.getBoundingClientRect();
        return (
          element.scrollTop > 0 &&
          active === element.querySelector(".quick-add-menu__item:last-of-type") &&
          activeRect.top >= gridRect.top - 1 &&
          activeRect.bottom <= gridRect.bottom + 1
        );
      }),
    )
    .toBe(true);
  await activeItemFits(true);
});

test("Publish focuses CodeMirror editors instead of Expand for empty Bash, Python, and SQL nodes", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const cases = [
    {
      operator: "bash",
      label: "Bash",
      field: "command",
      config: { command: "" },
    },
    {
      operator: "python",
      label: "Python",
      field: "code",
      config: { mode: "inline", code: "" },
    },
    {
      operator: "sql_execute",
      label: "SQL Execute",
      field: "sql",
      config: {
        data_source: "warehouse",
        sql: "",
        fetch_mode: "none",
        allow_multi_statement: false,
        autocommit: false,
      },
    },
  ];

  for (const testCase of cases) {
    const created = await page.request.post("/api/dags", {
      data: { name: `E2E publish editor focus ${testCase.operator} ${Date.now()}`, concurrency: 1 },
    });
    expect(created.status()).toBe(201);
    const dagId = (await created.json()).id as number;
    const definition = {
      nodes: [
        {
          id: "start",
          display_name: "Start",
          operator: "start",
          config: {},
          pass_output_to_downstream: false,
          inputs: [],
          position: { x: 40, y: 140 },
        },
        {
          id: "n2",
          display_name: testCase.label,
          operator: testCase.operator,
          config: testCase.config,
          pass_output_to_downstream: false,
          inputs: [],
          position: { x: 300, y: 140 },
        },
      ],
      edges: [{ source: "start", target: "n2" }],
      variables: [],
    };
    const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
      data: { definition },
    });
    expect(draft.status()).toBe(200);
    let publishWrites = 0;
    await page.route(new RegExp(`/api/dags/${dagId}/versions$`), async (route) => {
      if (route.request().method() === "POST") publishWrites += 1;
      await route.continue();
    });

    await page.goto(`/tasks/${dagId}/design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);
    await page.getByRole("button", { name: "Publish version" }).click();
    expect(publishWrites).toBe(0);
    await expect(page.locator("#design-inspector")).toContainText(testCase.label);

    const field = page.locator(`#design-inspector [data-field="${testCase.field}"]`);
    const editor = field.locator(".cm-content");
    await expect(editor).toBeFocused();
    await expect(field.getByRole("button", { name: "Expand" })).not.toBeFocused();
    expect(
      await page.evaluate(() => document.activeElement?.classList.contains("cm-content") ?? false),
    ).toBe(true);

    // Enter stays in the editor and does not open the expanded dialog.
    await page.keyboard.press("Enter");
    await expect(editor).toBeFocused();
    await expect(page.locator("[data-source-editor-layer]")).toBeHidden();
  }
});

test("node summaries and warning badges show on the canvas and Publish focuses the first invalid field", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E validation focus ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const longCommand =
    "echo this-is-a-very-long-command-that-should-be-truncated-on-the-node-card-instead-of-expanding-the-layout-0123456789";
  const validationDefinition = {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 140 },
      },
      {
        id: "n2",
        display_name: "Orders load",
        operator: "sql_execute",
        config: {
          data_source: "",
          sql: "",
          fetch_mode: "none",
          allow_multi_statement: false,
          autocommit: false,
        },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 280, y: 40 },
      },
      {
        id: "n3",
        display_name: "Wait a bit",
        operator: "timedelta",
        config: { seconds: 30 },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 280, y: 240 },
      },
      {
        id: "n4",
        display_name: "Echo step",
        operator: "bash",
        config: { command: longCommand },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 540, y: 40 },
      },
      {
        id: "n5",
        display_name: "Script job",
        operator: "python",
        config: { mode: "file", script: "etl/daily.sh" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 540, y: 240 },
      },
    ],
    edges: [
      { source: "start", target: "n2" },
      { source: "n2", target: "n3" },
      { source: "n3", target: "n4" },
      { source: "n4", target: "n5" },
    ],
    variables: [],
  };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: validationDefinition },
  });
  expect(draft.status()).toBe(200);
  let publishWrites = 0;
  await page.route(new RegExp(`/api/dags/${dagId}/versions$`), async (route) => {
    if (route.request().method() === "POST") publishWrites += 1;
    await route.continue();
  });

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(5);

  // Configured nodes show a compact summary instead of "Operator" before any
  // interaction, and long summaries wrap cleanly to at most 2 lines.
  const waitNode = page.getByTestId("operator-node-n3");
  await expect(waitNode.locator(".operator-node__type")).toHaveText("Wait · Wait 30s");
  await expect(waitNode.locator(".operator-node__type")).toHaveAttribute(
    "title",
    "Wait · Wait 30s",
  );
  const echoNode = page.getByTestId("operator-node-n4");
  await expect(echoNode.locator(".operator-node__type")).toContainText("Bash · echo this-is-a-very-long");
  await expect(echoNode.locator(".operator-node__type")).toHaveAttribute(
    "title",
    `Bash · ${longCommand}`,
  );
  const echoStyle = await echoNode.locator(".operator-node__type").evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      display: style.display,
      webkitLineClamp: style.webkitLineClamp,
      overflow: style.overflow,
      whiteSpace: style.whiteSpace,
    };
  });
  expect(["-webkit-box", "flow-root"]).toContain(echoStyle.display);
  expect({
    webkitLineClamp: echoStyle.webkitLineClamp,
    overflow: echoStyle.overflow,
    whiteSpace: echoStyle.whiteSpace,
  }).toEqual({
    webkitLineClamp: "2",
    overflow: "hidden",
    whiteSpace: "normal",
  });
  const echoBox = await echoNode.boundingBox();
  expect(echoBox?.width ?? 0).toBeLessThanOrEqual(265);

  // The unselected invalid SQL node carries a soft warning badge with reasons.
  const sqlNode = page.getByTestId("operator-node-n2");
  const sqlBadge = sqlNode.getByTestId("node-validation-badge-n2");
  await expect(sqlBadge).toBeVisible();
  await expect(sqlBadge).toHaveAttribute("data-invalid", "true");
  await expect(sqlBadge).toHaveAttribute("title", /Data source is required\./);
  await expect(sqlBadge).toHaveAttribute("title", /SQL is required\./);
  await expect(sqlBadge).toHaveClass(/is-incomplete/);

  // A non-empty format error appears inline as soon as the field has input.
  const scriptNode = page.getByTestId("operator-node-n5");
  await expect(scriptNode.getByTestId("node-validation-badge-n5")).toHaveAttribute(
    "title",
    /Script file must end in \.py\./,
  );
  await scriptNode.click();
  await expect(page.locator("#design-inspector")).toContainText("ID n5");
  await expect(
    page.locator('#design-inspector [data-field="script"] .inspector-error'),
  ).toHaveText("Script file must end in .py.");
  await expect(
    page.locator('#design-inspector [data-field="script"] .inspector-required'),
  ).toContainText("*");
  // Clearing a required field and leaving it shows the required error on blur.
  const scriptInput = page.locator(
    '#design-inspector [data-field="script"] input[aria-label="Script file path"]',
  );
  await scriptInput.fill("");
  await scriptInput.press("Tab");
  await expect(
    page.locator('#design-inspector [data-field="script"] .inspector-error'),
  ).toHaveText("Script file is required.");

  // Selecting a valid node then clicking Publish refuses the request, selects
  // the first invalid node, opens the inspector, and focuses the field.
  await echoNode.click();
  await expect(page.locator("#design-inspector")).toContainText("ID n4");
  await expect(page.locator("#design-inspector")).toContainText("Bash");
  await page.getByRole("button", { name: "Publish version" }).click();
  expect(publishWrites).toBe(0);
  await expect(
    page.getByRole("status").filter({ hasText: "Orders load: Data source is required." }),
  ).toBeVisible();
  await expect(page.locator("#design-inspector")).toContainText("ID n2");
  await expect(page.locator("#design-inspector")).toContainText("SQL Execute");
  await expect(
    page.locator('#design-inspector [data-field="data_source"] .inspector-error'),
  ).toHaveText("Data source is required.");
  await expect(page.locator('#design-inspector [data-field="data_source"] input')).toBeFocused();
  await expect(sqlBadge).toHaveClass(/is-error/);
  await expect(sqlBadge).toContainText("2");
});

test("Publish switches to the Advanced tab and focuses an invalid timeout", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E timeout focus ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: twoStepDefinition() },
  });
  expect(draft.status()).toBe(200);
  let publishWrites = 0;
  await page.route(new RegExp(`/api/dags/${dagId}/versions$`), async (route) => {
    if (route.request().method() === "POST") publishWrites += 1;
    await route.continue();
  });

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator('.react-flow__node[data-id="n2"]').click();
  await page.getByRole("tab", { name: "Advanced" }).click();
  const timeoutInput = page.getByRole("textbox", { name: "Timeout (seconds)" });
  await timeoutInput.fill("abc");
  await expect(page.locator('#design-inspector [data-field="timeout_seconds"] .inspector-error')).toContainText(
    "Timeout must be a number between 0 and 86400 seconds.",
  );
  await expect(page.locator(".inspector-error__raw code")).toHaveText("abc");
  await expect(page.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
    "data-tab-error",
    "true",
  );
  await expect(page.getByRole("tab", { name: "Advanced" }).locator(".inspector-tab__error-dot")).toBeVisible();
  const badge = page.getByTestId("node-validation-badge-n2");
  await expect(badge).toHaveAttribute("data-invalid", "true");
  await expect(badge).toHaveAttribute("title", /Timeout must be a number between 0 and 86400 seconds\./);

  // Move back to Config so Publish has to switch tabs itself.
  await page.getByRole("tab", { name: "Config" }).click();
  await expect(page.getByRole("tab", { name: "Config" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Publish version" }).click();
  expect(publishWrites).toBe(0);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Bash: Timeout must be a number between 0 and 86400 seconds." }),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(timeoutInput).toBeFocused();
  await expect(timeoutInput).toHaveValue("abc");
  await expect(badge).toHaveClass(/is-error/);
  await expect(badge).toContainText("1");
});

test("branch nodes show the missing branch edge on the card and in the inspector", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E branch validation ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const definition = {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 140 },
      },
      {
        id: "n2",
        display_name: "Route",
        operator: "branch",
        config: { left_node: "start", left_field: "ok", op: "==", right_kind: "bool", right: true },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 300, y: 140 },
      },
      {
        id: "n3",
        display_name: "Done",
        operator: "empty",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 560, y: 140 },
      },
    ],
    edges: [
      { source: "start", target: "n2" },
      { source: "n2", target: "n3", label: "true" },
    ],
    variables: [],
  };
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  const branchNode = page.getByTestId("operator-node-n2");
  await expect(branchNode.locator(".operator-node__type")).toHaveText(
    "Branch · start.ok == true",
  );
  const badge = branchNode.getByTestId("node-validation-badge-n2");
  await expect(badge).toHaveAttribute("data-invalid", "true");
  await expect(badge).toHaveAttribute(
    "title",
    "Connect both true and false branches (missing false).",
  );

  await branchNode.click();
  await expect(
    page.locator('#design-inspector [data-field="branches"] .inspector-error'),
  ).toHaveText("Connect both true and false branches (missing false).");

  await page.getByRole("button", { name: "Publish version" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Route: Connect both true and false branches (missing false)." }),
  ).toBeVisible();
  await expect(page.locator('#design-inspector [data-field="branches"]')).toBeFocused();
});
