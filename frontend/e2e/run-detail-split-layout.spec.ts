import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const THEME_STORAGE_KEY = "task-orchestrator-theme";
const LAYOUT_STORAGE_KEY = "taskops.runDetail.layout";
const RATIO_STORAGE_KEY = "taskops.runDetail.leftRatio";

async function json<T = unknown>(response: APIResponse): Promise<T> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return (response.status() === 204 ? null : await response.json()) as T;
}

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function waitForRun(page: Page, runId: number, want: string, timeout = 60_000) {
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/runs/${runId}`);
        if (!response.ok()) return `http-${response.status()}`;
        return ((await response.json()) as { status: string }).status;
      },
      { timeout },
    )
    .toBe(want);
}

async function publishAndRun(page: Page, prefix: string, definition: unknown) {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const created = await json<{ id: number }>(
    await page.request.post("/api/dags", {
      data: { name: `${prefix} ${suffix}`, concurrency: 2 },
    }),
  );
  await json(await page.request.post(`/api/dags/${created.id}/versions`, { data: { definition } }));
  const triggered = await page.request.post(`/api/dags/${created.id}/trigger`, {
    data: { inputs: {} },
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = ((await triggered.json()) as { id: number }).id;
  await waitForRun(page, runId, "success");
  return { dagId: created.id, runId, suffix };
}

async function seedLogRun(page: Page) {
  const buildReport = [
    "import sys",
    "print('USER_OUTPUT_BUILD_REPORT')",
    "print('TECH_STDERR_BUILD_REPORT', file=sys.stderr)",
  ].join("\n");
  const summarize = [
    "import sys",
    "print('USER_OUTPUT_SUMMARIZE')",
    "print('TECH_STDERR_SUMMARIZE', file=sys.stderr)",
  ].join("\n");
  return publishAndRun(page, "E2E run detail console", {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [],
        position: { x: 40, y: 120 },
      },
      {
        id: "build_report",
        display_name: "Build Report",
        operator: "python",
        config: { code: buildReport },
        position: { x: 300, y: 120 },
      },
      {
        id: "summarize",
        display_name: "Summarize",
        operator: "python",
        config: { code: summarize },
        position: { x: 560, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "build_report" },
      { source: "build_report", target: "summarize" },
    ],
    variables: [],
  });
}

async function seedBranchRun(page: Page) {
  return publishAndRun(page, "E2E run detail branch layout", {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [],
        position: { x: 40, y: 120 },
      },
      {
        id: "gate",
        display_name: "Route gate",
        operator: "python_branch",
        config: { code: "print('BRANCH \"left\"')" },
        position: { x: 280, y: 120 },
      },
      {
        id: "left",
        display_name: "Left branch",
        operator: "bash",
        config: { command: "echo left-branch-output" },
        position: { x: 520, y: 40 },
      },
      {
        id: "right",
        display_name: "Right branch",
        operator: "bash",
        config: { command: "echo right-branch-output" },
        position: { x: 520, y: 200 },
      },
      {
        id: "join",
        display_name: "Join branch",
        operator: "bash",
        config: { command: "echo joined-branch-output" },
        trigger_rule: "none_failed_min_one_success",
        position: { x: 760, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "gate" },
      { source: "gate", target: "left" },
      { source: "gate", target: "right" },
      { source: "left", target: "join" },
      { source: "right", target: "join" },
    ],
    variables: [],
  });
}

type Box = { x: number; y: number; width: number; height: number; right: number; bottom: number };

async function boxes(page: Page) {
  return page.evaluate(() => {
    const rect = (selector: string): Box | null => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        right: box.right,
        bottom: box.bottom,
      };
    };
    const node = (id: string) => rect(`[data-testid="snapshot-node-${id}"]`);
    return {
      console: rect(".run-console"),
      canvas: rect(".run-detail-canvas"),
      splitter: rect('[data-testid="run-layout-splitter"]'),
      panes: rect(".run-detail-panes"),
      nodes: {
        start: node("start"),
        gate: node("gate"),
        left: node("left"),
        right: node("right"),
        join: node("join"),
      },
    };
  });
}

function parseRgb(color: string): [number, number, number] | null {
  const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

async function consoleStyle(page: Page, rootSelector: string) {
  return page.evaluate((selector) => {
    const root = document.querySelector<HTMLElement>(selector);
    if (!root) return null;
    const attempt = root.matches(".attempt-log")
      ? root
      : root.querySelector<HTMLElement>(".attempt-log");
    const message = attempt?.querySelector<HTMLElement>(
      '[data-log-line] span:last-child',
    );
    const rootStyle = getComputedStyle(root);
    const attemptStyle = attempt ? getComputedStyle(attempt) : null;
    return {
      background: rootStyle.backgroundColor,
      rootColor: rootStyle.color,
      fontFamily: attemptStyle?.fontFamily ?? rootStyle.fontFamily,
      fontSize: attemptStyle?.fontSize ?? rootStyle.fontSize,
      lineHeight: attemptStyle?.lineHeight ?? rootStyle.lineHeight,
      attemptColor: attemptStyle?.color ?? rootStyle.color,
      messageColor: message ? getComputedStyle(message).color : null,
    };
  }, rootSelector);
}

test("log view toggles stay idempotent and both consoles share the active theme surface", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const { runId } = await seedLogRun(page);

  for (const theme of ["light", "dark"] as const) {
    await page.goto("/runs");
    await page.evaluate(
      ([key, value]) => window.localStorage.setItem(key, value),
      [THEME_STORAGE_KEY, theme],
    );
    await page.goto(`/runs/${runId}`);
    await expect(page.getByRole("heading", { name: `Run ${runId}` })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success");
    if (theme === "dark") {
      await expect(page.locator("html")).toHaveClass(/dark/);
    } else {
      await expect(page.locator("html")).not.toHaveClass(/dark/);
    }

    const allLogs = page.getByTestId("run-log-viewport");
    await expect(allLogs).toContainText("USER_OUTPUT_BUILD_REPORT", { timeout: 20_000 });
    const aggregatedStyle = await consoleStyle(page, '[data-testid="run-log-viewport"]');
    expect(aggregatedStyle).not.toBeNull();

    await page.locator(".react-flow__node").filter({ hasText: "Build Report" }).click();
    const singleLog = page.getByTestId("attempt-log-viewport");
    await expect(singleLog).toContainText("USER_OUTPUT_BUILD_REPORT", { timeout: 20_000 });
    const singleStyle = await consoleStyle(page, '[data-testid="attempt-log-viewport"]');
    expect(singleStyle).not.toBeNull();

    expect(singleStyle!.background).toBe(aggregatedStyle!.background);
    expect(singleStyle!.fontFamily).toBe(aggregatedStyle!.fontFamily);
    expect(singleStyle!.fontSize).toBe(aggregatedStyle!.fontSize);
    expect(singleStyle!.lineHeight).toBe(aggregatedStyle!.lineHeight);
    expect(singleStyle!.attemptColor).toBe(aggregatedStyle!.attemptColor);
    expect(singleStyle!.messageColor).toBe(aggregatedStyle!.messageColor);

    const rgb = parseRgb(singleStyle!.background);
    expect(rgb).not.toBeNull();
    if (theme === "light") {
      // Light mode uses a soft console surface, never the old near-black frame.
      expect(Math.min(...rgb!)).toBeGreaterThan(200);
      expect(singleStyle!.background).not.toBe("rgb(11, 14, 20)");
      expect(singleStyle!.background).not.toBe("rgb(0, 0, 0)");
    } else {
      expect(Math.max(...rgb!)).toBeLessThan(64);
    }

    if (theme === "light") {
      await page.getByTestId("log-view-output").click();
      await expect(page.getByTestId("log-eof-note")).toContainText("filtered line");
      await expect(singleLog).toContainText("USER_OUTPUT_BUILD_REPORT");
      await expect(singleLog).not.toContainText("TECH_STDERR_BUILD_REPORT");

      // Clicking the already active Output only button must be a no-op.
      await page.getByTestId("log-view-output").click();
      await page.getByTestId("log-view-output").click();
      await expect(page.getByText("Reading log")).toHaveCount(0);
      await expect(singleLog).toContainText("USER_OUTPUT_BUILD_REPORT");
      await expect(singleLog).not.toHaveText(/^\s*Reading log\s*$/);

      await page.getByTestId("log-view-all").click();
      await expect(page.getByTestId("log-eof-note")).toContainText("bytes");
      await expect(singleLog).toContainText("TECH_STDERR_BUILD_REPORT");

      // Clicking the already active All logs button must also be a no-op.
      await page.getByTestId("log-view-all").click();
      await page.getByTestId("log-view-all").click();
      await expect(page.getByText("Reading log")).toHaveCount(0);
      await expect(singleLog).toContainText("TECH_STDERR_BUILD_REPORT");
      await expect(singleLog).toContainText("USER_OUTPUT_BUILD_REPORT");
    }
  }
});

test("split layout resizes, persists, falls back on narrow screens and lays out branches vertically", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.evaluate(
    ([layoutKey, ratioKey]) => {
      window.localStorage.removeItem(layoutKey);
      window.localStorage.removeItem(ratioKey);
    },
    [LAYOUT_STORAGE_KEY, RATIO_STORAGE_KEY],
  );
  const { runId } = await seedBranchRun(page);

  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("heading", { name: `Run ${runId}` })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
    timeout: 30_000,
  });
  const workspace = page.locator(".run-detail-workspace");
  const toggle = page.getByTestId("run-layout-toggle");
  await expect(workspace).toHaveAttribute("data-layout-mode", "stacked");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toContainText("Split view");
  await expect(page.locator(".react-flow__node")).toHaveCount(5);

  const stacked = await boxes(page);
  expect(stacked.canvas).not.toBeNull();
  expect(stacked.console).not.toBeNull();
  expect(stacked.canvas!.y).toBeLessThan(stacked.console!.y);

  await toggle.click();
  await expect(workspace).toHaveAttribute("data-layout-mode", "split");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toContainText("Stacked view");
  await expect(page.getByTestId("run-layout-splitter")).toBeVisible();
  await expect
    .poll(async () => {
      const current = await boxes(page);
      return Boolean(
        current.console &&
          current.canvas &&
          current.console.right < current.canvas.x &&
          current.nodes.left &&
          current.nodes.right &&
          current.nodes.left.right < current.nodes.right.x,
      );
    })
    .toBe(true);
  expect(
    await page.evaluate(([key]) => window.localStorage.getItem(key), [LAYOUT_STORAGE_KEY]),
  ).toBe("split");

  const split = await boxes(page);
  expect(split.console!.x + split.console!.width).toBeLessThanOrEqual(split.canvas!.x + 1);
  expect(split.splitter).not.toBeNull();
  expect(split.splitter!.x).toBeGreaterThanOrEqual(split.console!.right - 1);
  expect(split.splitter!.x + split.splitter!.width).toBeLessThanOrEqual(split.canvas!.x + 1);
  expect(Math.abs(split.console!.y - split.canvas!.y)).toBeLessThan(4);
  expect(split.console!.width).toBeGreaterThan(280);
  expect(split.canvas!.width).toBeGreaterThan(280);
  expect(split.console!.height).toBeGreaterThan(400);
  expect(split.canvas!.height).toBeGreaterThan(400);

  // Vertical orientation: upstream above downstream, siblings side-by-side.
  expect(split.nodes.start!.y).toBeLessThan(split.nodes.gate!.y);
  expect(split.nodes.gate!.y).toBeLessThan(split.nodes.left!.y);
  expect(split.nodes.gate!.y).toBeLessThan(split.nodes.right!.y);
  expect(split.nodes.left!.y).toBeLessThan(split.nodes.join!.y);
  expect(split.nodes.right!.y).toBeLessThan(split.nodes.join!.y);
  expect(Math.abs(split.nodes.left!.y - split.nodes.right!.y)).toBeLessThan(4);
  expect(split.nodes.left!.x).toBeLessThan(split.nodes.right!.x);
  expect(split.nodes.left!.right).toBeLessThanOrEqual(split.nodes.right!.x + 1);
  await expect(page.locator(".run-snapshot")).toHaveAttribute("data-orientation", "vertical");

  const splitter = page.getByTestId("run-layout-splitter");
  const splitterBox = await splitter.boundingBox();
  expect(splitterBox).not.toBeNull();
  const startX = splitterBox!.x + splitterBox!.width / 2;
  const startY = splitterBox!.y + splitterBox!.height / 2;
  const widthBeforeDrag = split.console!.width;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 130, startY, { steps: 10 });
  await page.mouse.up();
  await expect
    .poll(async () => (await boxes(page)).console!.width)
    .toBeLessThan(widthBeforeDrag - 70);
  expect(await page.evaluate(() => document.body.style.userSelect)).toBe("");
  expect(await page.evaluate(() => document.body.style.cursor)).toBe("");
  const storedAfterDrag = Number(
    await page.evaluate(([key]) => window.localStorage.getItem(key), [RATIO_STORAGE_KEY]),
  );
  expect(storedAfterDrag).toBeGreaterThanOrEqual(0.3);
  expect(storedAfterDrag).toBeLessThanOrEqual(0.7);

  // Keyboard fine-tuning and double-click reset.
  const valueBeforeKeys = Number(await splitter.getAttribute("aria-valuenow"));
  await splitter.focus();
  await page.keyboard.press("ArrowRight");
  await expect(splitter).toHaveAttribute("aria-valuenow", String(valueBeforeKeys + 2));
  await page.keyboard.press("ArrowLeft");
  await expect(splitter).toHaveAttribute("aria-valuenow", String(valueBeforeKeys));
  await splitter.dblclick();
  await expect(splitter).toHaveAttribute("aria-valuenow", "50");

  // Extreme drags never collapse either pane to zero.
  const afterReset = await boxes(page);
  const resetSplitterBox = await splitter.boundingBox();
  const resetCenterX = resetSplitterBox!.x + resetSplitterBox!.width / 2;
  const resetCenterY = resetSplitterBox!.y + resetSplitterBox!.height / 2;
  await page.mouse.move(resetCenterX, resetCenterY);
  await page.mouse.down();
  await page.mouse.move(resetCenterX - 4000, resetCenterY, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBe(30);
  const draggedLeft = await boxes(page);
  expect(draggedLeft.console!.width).toBeGreaterThanOrEqual(afterReset.panes!.width * 0.29);
  expect(draggedLeft.canvas!.width).toBeGreaterThanOrEqual(295);

  const leftBox = await splitter.boundingBox();
  await page.mouse.move(leftBox!.x + 5, resetCenterY);
  await page.mouse.down();
  await page.mouse.move(leftBox!.x + 5000, resetCenterY, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBe(70);
  const draggedRight = await boxes(page);
  expect(draggedRight.console!.width).toBeLessThanOrEqual(afterReset.panes!.width * 0.71);
  expect(draggedRight.canvas!.width).toBeGreaterThanOrEqual(295);

  // Leave a non-default ratio, reload, and confirm both preferences persisted.
  await splitter.dblclick();
  await expect(splitter).toHaveAttribute("aria-valuenow", "50");
  const resetBox = await splitter.boundingBox();
  await page.mouse.move(resetBox!.x + 5, resetCenterY);
  await page.mouse.down();
  await page.mouse.move(resetBox!.x - 100, resetCenterY, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Number(await splitter.getAttribute("aria-valuenow"))).toBeLessThan(50);
  const persistedRatio = Number(
    await page.evaluate(([key]) => window.localStorage.getItem(key), [RATIO_STORAGE_KEY]),
  );
  const persistedWidth = (await boxes(page)).console!.width;

  await page.reload();
  await expect(page.getByRole("heading", { name: `Run ${runId}` })).toBeVisible({
    timeout: 20_000,
  });
  await expect(workspace).toHaveAttribute("data-layout-mode", "split");
  await expect(page.getByTestId("run-layout-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => {
      const current = await boxes(page);
      return Boolean(current.console && current.canvas && current.console.right < current.canvas.x);
    })
    .toBe(true);
  const reloaded = await boxes(page);
  expect(Math.abs(reloaded.console!.width - persistedWidth)).toBeLessThan(2);
  expect(reloaded.nodes.start!.y).toBeLessThan(reloaded.nodes.gate!.y);
  expect(reloaded.nodes.left!.right).toBeLessThanOrEqual(reloaded.nodes.right!.x + 1);
  expect(
    await page.evaluate(([key]) => window.localStorage.getItem(key), [LAYOUT_STORAGE_KEY]),
  ).toBe("split");
  expect(
    Number(await page.evaluate(([key]) => window.localStorage.getItem(key), [RATIO_STORAGE_KEY])),
  ).toBeCloseTo(persistedRatio, 5);

  // Narrow viewports fall back to stacked without overwriting the desktop preference.
  for (const width of [900, 768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(workspace, `width ${width}`).toHaveAttribute("data-layout-mode", "stacked");
    await expect(page.getByTestId("run-layout-toggle"), `width ${width}`).toHaveCount(0);
    await expect(page.getByTestId("run-layout-splitter"), `width ${width}`).toHaveCount(0);
    await expect
      .poll(async () => {
        const current = await boxes(page);
        return Boolean(current.canvas && current.console && current.canvas.bottom < current.console.y);
      })
      .toBe(true);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth, `width ${width} overflow`).toBeLessThanOrEqual(
      overflow.clientWidth + 1,
    );
    expect(
      await page.evaluate(([key]) => window.localStorage.getItem(key), [LAYOUT_STORAGE_KEY]),
      `width ${width} stored layout`,
    ).toBe("split");
  }

  // Returning to a wide viewport restores split view and vertical DAG layout.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(workspace).toHaveAttribute("data-layout-mode", "split");
  await expect(page.getByTestId("run-layout-toggle")).toBeVisible();
  await expect
    .poll(async () => {
      const current = await boxes(page);
      return Boolean(current.console && current.canvas && current.console.right < current.canvas.x);
    })
    .toBe(true);
  const restored = await boxes(page);
  expect(Math.abs(restored.console!.width - persistedWidth)).toBeLessThan(2);
  expect(restored.nodes.start!.y).toBeLessThan(restored.nodes.gate!.y);
});

test("readers without DAG permission get full-width logs and no layout toggle", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const { dagId, runId, suffix } = await seedLogRun(page);
  const username = `e2e_layout_viewer_${suffix}`;
  const password = "ViewerPass123!";
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password, is_global_admin: false },
    }),
  );
  const roles = await json<Array<{ id: number; name: string }>>(
    await page.request.get("/api/roles"),
  );
  const viewerRole = roles.find((role) => role.name === "Viewer");
  expect(viewerRole, "Viewer role").toBeTruthy();
  const current = await json<{ entries: Array<Record<string, unknown>> }>(
    await page.request.get(`/api/dags/${dagId}/acls`),
  );
  await json(
    await page.request.put(`/api/dags/${dagId}/acls`, {
      data: {
        entries: [
          ...current.entries.map((entry) => ({
            subject_type: entry.subject_type,
            subject_id: entry.subject_id,
            role_id: entry.role_id,
          })),
          { subject_type: "user", subject_id: username, role_id: viewerRole!.id },
        ],
      },
    }),
  );

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const viewerPage = await context.newPage();
    await signIn(viewerPage, username, password);
    await viewerPage.goto(`/runs/${runId}`);
    await expect(viewerPage.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
      timeout: 30_000,
    });
    await expect(viewerPage.locator(".run-detail-canvas")).toHaveCount(0);
    await expect(viewerPage.getByTestId("run-layout-toggle")).toHaveCount(0);
    await expect(viewerPage.getByTestId("run-layout-splitter")).toHaveCount(0);
    const consoleRegion = viewerPage.getByRole("region", { name: "Run log console" });
    await expect(consoleRegion).toBeVisible();
    await expect(consoleRegion).toContainText("USER_OUTPUT_BUILD_REPORT", { timeout: 20_000 });
    const geometry = await viewerPage.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(".run-console")?.getBoundingClientRect();
      const panes = document.querySelector<HTMLElement>(".run-detail-panes")?.getBoundingClientRect();
      return {
        panelWidth: panel?.width ?? 0,
        panesWidth: panes?.width ?? 0,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    expect(geometry.panelWidth).toBeGreaterThan(geometry.panesWidth - 2);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
  } finally {
    await context.close();
  }
});

test("streamlined run detail keeps console tab across pane click, shows grouped XCom, and hides ineffective split controls", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.evaluate(
    ([layoutKey]) => window.localStorage.removeItem(layoutKey),
    [LAYOUT_STORAGE_KEY],
  );
  const { runId } = await publishAndRun(page, "streamlined-xcom", {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        position: { x: 40, y: 120 },
        pass_output_to_downstream: false,
      },
      {
        id: "extract",
        display_name: "Extract Data",
        operator: "bash",
        config: {
          command: "echo 'XCOM {\"rows\": 7, \"source\": \"orders.csv\"}'",
        },
        position: { x: 280, y: 120 },
        pass_output_to_downstream: false,
      },
      {
        id: "empty_step",
        display_name: "Quiet Step",
        operator: "bash",
        config: { command: "echo done" },
        position: { x: 520, y: 120 },
        pass_output_to_downstream: false,
      },
    ],
    edges: [
      { source: "start", target: "extract" },
      { source: "extract", target: "empty_step" },
    ],
    variables: [],
  });

  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
    timeout: 30_000,
  });

  // Hint is direction-neutral (never says "below").
  await expect(page.getByTestId("run-canvas-hint")).not.toContainText("below");

  // Stacked mode shows horizontal resize handle and Collapse console button.
  await expect(page.locator(".run-console__resize")).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse console" })).toBeVisible();

  // Switch to Split view: horizontal resize grip and Collapse button disappear, console stays open.
  await page.getByTestId("run-layout-toggle").click();
  await expect(page.locator(".run-detail-workspace")).toHaveAttribute("data-layout-mode", "split");
  await expect(page.locator(".run-console__resize")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Collapse console" })).toHaveCount(0);
  await expect(page.locator(".run-console__body")).toBeVisible();
  await expect(page.getByTestId("run-canvas-hint")).not.toContainText("below");

  // Switch back to Stacked view: both controls return.
  await page.getByTestId("run-layout-toggle").click();
  await expect(page.locator(".run-detail-workspace")).toHaveAttribute("data-layout-mode", "stacked");
  await expect(page.locator(".run-console__resize")).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse console" })).toBeVisible();

  // Redundant toolbar buttons are absent.
  await expect(page.getByTestId("canvas-all-nodes")).toHaveCount(0);
  await expect(page.getByTestId("back-to-all-logs")).toHaveCount(0);
  await expect(page.locator(".run-detail-canvas__actions").getByRole("button", { name: "Logs" })).toHaveCount(0);

  // Hovering a node does not show a Logs button in the popover.
  const extractNode = page.getByTestId("snapshot-node-extract");
  await extractNode.hover();
  await expect(page.locator(".ant-popover").getByRole("button", { name: "Logs" })).toHaveCount(0);

  // All-run XCom Output groups nodes even when pass_output_to_downstream is false.
  await page.getByRole("tab", { name: "XCom Output" }).click();
  const group = page.getByTestId("xcom-group-extract");
  await expect(group).toBeVisible({ timeout: 15_000 });
  await expect(group).toContainText("Extract Data");
  await expect(group).toContainText("orders.csv");

  // Selecting a node preserves the XCom Output tab.
  await extractNode.click();
  await expect(page.getByRole("tab", { name: "XCom Output" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".run-console__body")).toContainText("orders.csv");
  await expect(page.getByTestId("clear-node-selection")).toBeVisible();

  // Switching to a node without XCom keeps XCom Output active and shows node empty state.
  await page.getByTestId("snapshot-node-empty_step").click();
  await expect(page.getByRole("tab", { name: "XCom Output" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".run-console__body")).toContainText("This node has no XCom.");

  // Clicking empty canvas clears selection and preserves XCom Output tab.
  const paneBox = await page.locator(".react-flow__pane").boundingBox();
  expect(paneBox).not.toBeNull();
  await page.mouse.click(paneBox!.x + 12, paneBox!.y + 12);
  await expect(page.getByTestId("clear-node-selection")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "XCom Output" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("xcom-group-extract")).toBeVisible();

  // Clicking × also clears selection while keeping the active tab.
  await extractNode.click();
  await expect(page.getByTestId("clear-node-selection")).toBeVisible();
  await page.getByTestId("clear-node-selection").click();
  await expect(page.getByTestId("clear-node-selection")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "XCom Output" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("xcom-group-extract")).toBeVisible();
});
