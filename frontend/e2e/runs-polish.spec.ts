import { expect, test, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

type Probe = {
  start: number;
  skeleton: number;
  earlySpinner: number;
  earlyBar: number;
  spinner: number;
  bars: number;
  skeletonTotal: number;
  earlySpinnerTotal: number;
  earlyBarTotal: number;
};

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function chainDefinition() {
  const node = (id: string, label: string) => ({
    id,
    display_name: label,
    operator: "bash",
    config: { command: "true" },
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 0, y: 0 },
  });
  return {
    nodes: [node("start", "Start"), node("extract", "Extract"), node("load", "Load")],
    edges: [
      { source: "start", target: "extract" },
      { source: "extract", target: "load" },
    ],
    variables: [],
  };
}

async function createTask(page: Page, name: string): Promise<number> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 10 },
  });
  expect(created.status(), await created.text()).toBe(201);
  return ((await created.json()) as { id: number }).id;
}

async function triggerAndWait(page: Page, dagId: number): Promise<number> {
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition: chainDefinition() },
  });
  expect(version.status(), await version.text()).toBe(201);
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = ((await triggered.json()) as { id: number }).id;
  await expect
    .poll(
      async () => {
        const body = (await (await page.request.get(`/api/runs/${runId}`)).json()) as {
          status: string;
        };
        return body.status;
      },
      { timeout: 40_000 },
    )
    .toBe("success");
  return runId;
}

/**
 * Hold GET requests for one endpoint until the test releases them, so the
 * loading state can be inspected without racing a fast local response.
 */
async function holdEndpoint(page: Page, pathname: string) {
  const state = {
    hold: false,
    holding: false,
    release: null as (() => void) | null,
  };
  await page.route(`**${pathname}*`, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== "GET" || url.pathname !== pathname) {
      await route.continue();
      return;
    }
    if (state.hold) {
      state.holding = true;
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
      state.holding = false;
    }
    try {
      await route.continue();
    } catch {
      // The view may abort a superseded request.
    }
  });
  return {
    arm() {
      state.hold = true;
      state.holding = false;
    },
    isHolding() {
      return state.holding;
    },
    release() {
      state.hold = false;
      const resolve = state.release;
      state.release = null;
      resolve?.();
    },
  };
}

async function installProbe(page: Page) {
  await page.evaluate(() => {
    const probe: Probe = {
      start: 0,
      skeleton: 0,
      earlySpinner: 0,
      earlyBar: 0,
      spinner: 0,
      bars: 0,
      skeletonTotal: 0,
      earlySpinnerTotal: 0,
      earlyBarTotal: 0,
    };
    (window as unknown as { __runsProbe: Probe }).__runsProbe = probe;
    const spinSelector = '[data-testid="runs-loading"] svg, button[aria-label="Refresh"] svg';
    const skeletonSelector =
      '[data-testid="task-runs-skeleton-row"], [data-testid="node-runs-skeleton-row"]';
    const recordSpinner = (now: number) => {
      probe.spinner += 1;
      if (probe.start > 0 && now - probe.start < 130) {
        probe.earlySpinner += 1;
        probe.earlySpinnerTotal += 1;
      }
    };
    new MutationObserver((records) => {
      const now = performance.now();
      for (const record of records) {
        if (record.type === "attributes") {
          const element = record.target;
          if (
            element instanceof Element &&
            element.matches(spinSelector) &&
            element.classList.contains("animate-spin")
          ) {
            recordSpinner(now);
          }
          continue;
        }
        for (const raw of Array.from(record.addedNodes)) {
          if (!(raw instanceof Element)) continue;
          if (raw.matches(skeletonSelector) || raw.querySelector(skeletonSelector)) {
            probe.skeleton += 1;
            probe.skeletonTotal += 1;
          }
          const spinners = [
            ...(raw.matches(spinSelector) ? [raw] : []),
            ...Array.from(raw.querySelectorAll(spinSelector)),
          ];
          for (const spinner of spinners) {
            if (spinner.classList.contains("animate-spin")) recordSpinner(now);
          }
          if (raw.matches('[role="progressbar"]') || raw.querySelector('[role="progressbar"]')) {
            probe.bars += 1;
            if (probe.start > 0 && now - probe.start < 130) {
              probe.earlyBar += 1;
              probe.earlyBarTotal += 1;
            }
          }
        }
      }
    }).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
  });
}

async function resetProbe(page: Page, startTimer: boolean) {
  await page.evaluate((withTimer) => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = withTimer ? performance.now() : 0;
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
  }, startTimer);
}

async function readProbe(page: Page): Promise<Probe> {
  return page.evaluate(() => (window as unknown as { __runsProbe: Probe }).__runsProbe);
}

async function clickRangeButtonWithProbe(page: Page, label: string) {
  await page.evaluate((text) => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const group = document.querySelector('[role="group"][aria-label="Time range"]');
    const button = Array.from(group?.querySelectorAll("button") ?? []).find(
      (item) => item.textContent?.trim() === text,
    );
    if (!button) throw new Error(`Time range ${text} is not rendered`);
    button.click();
  }, label);
}

function expectNoEarlyFlicker(probe: Probe) {
  expect(probe.skeleton, "skeleton rows must never appear after the first load").toBe(0);
  expect(probe.earlyBar, "the progress bar must wait at least 150ms").toBe(0);
  expect(probe.earlySpinner, "loading spinners must wait at least 150ms").toBe(0);
}

async function expectSingleLineTimestamp(cell: Locator, timestamp: RegExp) {
  await expect(cell).toHaveText(timestamp);
  const span = cell.locator("span.font-mono").first();
  await expect(span).toHaveText(timestamp);
  const metrics = await span.evaluate((element) => ({
    whiteSpace: getComputedStyle(element).whiteSpace,
    rects: element.getClientRects().length,
    height: element.getBoundingClientRect().height,
  }));
  expect(metrics.whiteSpace).toBe("nowrap");
  expect(metrics.rects).toBe(1);
  expect(metrics.height).toBeLessThan(24);
}

const FULL_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

test("runs filters keep rows, delay progress, and never flash skeletons or # prefixes", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const taskName = `E2E runs polish ${stamp}`;
  const otherTaskName = `E2E runs empty ${stamp}`;
  const dagId = await createTask(page, taskName);
  const otherDagId = await createTask(page, otherTaskName);
  const runId = await triggerAndWait(page, dagId);

  const rscRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/runs" && url.searchParams.has("_rsc")) {
      rscRequests.push(request.url());
    }
  });

  await page.goto(`/runs?tab=task-runs&dag_id=${dagId}`);
  const taskPanel = page.getByRole("tabpanel", { name: "Task Runs" });
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  const runLink = taskPanel.getByRole("link", { name: String(runId), exact: true });
  await expect(runLink).toBeVisible({ timeout: 20_000 });
  await expect(taskPanel.getByRole("link", { name: `#${runId}`, exact: true })).toHaveCount(0);
  const taskRow = runLink.locator("xpath=ancestor::tr");
  await expect(taskRow).not.toContainText(`#${runId}`);
  await expectSingleLineTimestamp(taskRow.getByRole("cell").nth(6), FULL_TIMESTAMP);
  await expectSingleLineTimestamp(taskRow.getByRole("cell").nth(7), FULL_TIMESTAMP);

  await installProbe(page);
  const taskHold = await holdEndpoint(page, "/api/runs");
  const taskCard = taskPanel.getByTestId("task-runs-table-card");
  const taskBar = page.getByTestId("task-runs-loading-bar");
  const taskSpinner = taskPanel.getByTestId("runs-loading").locator("svg.animate-spin");

  // Has data -> 0 results (Status = Failed).
  await taskPanel.getByLabel("Status filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  taskHold.arm();
  await page.evaluate(() => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="failed"]');
    if (!option) throw new Error("Failed status option is not open");
    option.click();
  });
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(taskRow).toBeVisible();
  await expect(taskCard).toHaveAttribute("aria-busy", "true");
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  await expect(taskSpinner).toBeVisible();
  await expect(taskRow).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(taskBar).toHaveCount(0);
  await expect(taskPanel.getByText("No runs match these filters", { exact: true })).toBeVisible();
  await expect(taskRow).toHaveCount(0);
  expectNoEarlyFlicker(await readProbe(page));

  // 0 results -> data again (Status cleared); the empty state stays put while loading.
  await taskPanel.getByLabel("Status filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  taskHold.arm();
  await page.evaluate(() => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="failed"]');
    if (!option) throw new Error("Failed status option is not open");
    option.click();
  });
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(taskPanel.getByText("No runs match these filters", { exact: true })).toBeVisible();
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  await expect(taskSpinner).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(taskBar).toHaveCount(0);
  await expect(runLink).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  // Deselect the URL-seeded task so the next pick targets a task with no runs.
  await taskPanel.getByLabel("Task filter").click();
  await page.locator(`[role="option"][data-value="${dagId}"]`).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(runLink).toBeVisible();

  // Data -> 0 results by Task filter (a task with no runs), then back to data by adding the original task.
  await taskPanel.getByLabel("Task filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  taskHold.arm();
  await page.evaluate((optionValue) => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>(
      `[role="option"][data-value="${optionValue}"]`,
    );
    if (!option) throw new Error("Task option is not open");
    option.click();
  }, String(otherDagId));
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(runLink).toBeVisible();
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(taskBar).toHaveCount(0);
  await expect(taskPanel.getByText("No runs match these filters", { exact: true })).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  await taskPanel.getByLabel("Task filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  taskHold.arm();
  await page.evaluate((optionValue) => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>(
      `[role="option"][data-value="${optionValue}"]`,
    );
    if (!option) throw new Error("Task option is not open");
    option.click();
  }, String(dagId));
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(taskPanel.getByText("No runs match these filters", { exact: true })).toBeVisible();
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(runLink).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  // Trigger filter: Manual data -> Scheduled (0 results) -> all triggers (data).
  await taskPanel.getByLabel("Trigger filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  taskHold.arm();
  await page.evaluate(() => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="scheduled"]');
    if (!option) throw new Error("Scheduled trigger option is not open");
    option.click();
  });
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(runLink).toBeVisible();
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(taskPanel.getByText("No runs match these filters", { exact: true })).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  await taskPanel.getByLabel("Trigger filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  taskHold.arm();
  await page.evaluate(() => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="scheduled"]');
    if (!option) throw new Error("Scheduled trigger option is not open");
    option.click();
  });
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(taskPanel.getByText("No runs match these filters", { exact: true })).toBeVisible();
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(runLink).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  // Time range: 24h -> 1h still returns the row, keeping it while loading.
  taskHold.arm();
  await clickRangeButtonWithProbe(page, "1h");
  await expect.poll(() => taskHold.isHolding()).toBe(true);
  await expect(runLink).toBeVisible();
  await expect(taskBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  taskHold.release();
  await expect(taskCard).toHaveAttribute("aria-busy", "false");
  await expect(runLink).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  // Tab switch uses history state, keeps panels mounted, and triggers no RSC fetch.
  await taskPanel.evaluate((element) => {
    (element as HTMLElement).dataset.e2eKept = "task-runs";
  });
  rscRequests.length = 0;
  await resetProbe(page, false);
  await page.getByRole("tab", { name: "Node Runs" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs\\?tab=node-runs&dag_id=${dagId}$`));
  await expect(nodePanel).toBeVisible();
  await expect(taskPanel).toBeHidden();
  const nodeCheckbox = nodePanel.getByRole("checkbox", {
    name: `Select node Load in run ${runId}`,
  });
  await expect(nodeCheckbox).toBeVisible({ timeout: 20_000 });
  const nodeRow = nodeCheckbox.locator("xpath=ancestor::tr");
  await expect(nodeRow).toBeVisible();
  await expect(
    nodePanel.getByRole("link", { name: String(runId), exact: true }).first(),
  ).toBeVisible();
  await expect(nodePanel.getByRole("link", { name: `#${runId}`, exact: true })).toHaveCount(0);
  await expect(nodeRow.getByRole("link", { name: String(runId), exact: true })).toHaveText(
    String(runId),
  );
  await expect(nodeRow.getByRole("cell").nth(5)).toHaveText("1");
  await expectSingleLineTimestamp(nodeRow.getByRole("cell").nth(7), FULL_TIMESTAMP);
  await expectSingleLineTimestamp(nodeRow.getByRole("cell").nth(8), FULL_TIMESTAMP);
  await page.waitForTimeout(250);
  {
    const probe = await readProbe(page);
    expect(probe.skeleton).toBe(0);
    expect(probe.bars).toBe(0);
    expect(probe.spinner).toBe(0);
  }
  expect(rscRequests).toEqual([]);

  // Node Runs filter: rows -> 0 results -> rows again without skeletons or early spinners.
  const nodeHold = await holdEndpoint(page, "/api/node-runs");
  const nodeCard = nodePanel.getByTestId("node-runs-table-card");
  const nodeBar = page.getByTestId("node-runs-loading-bar");

  await resetProbe(page, true);
  await nodePanel.getByLabel("Status filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  nodeHold.arm();
  await page.evaluate(() => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="failed"]');
    if (!option) throw new Error("Failed status option is not open");
    option.click();
  });
  await expect.poll(() => nodeHold.isHolding()).toBe(true);
  await expect(nodeRow).toBeVisible();
  await expect(nodeBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  nodeHold.release();
  await expect(nodeCard).toHaveAttribute("aria-busy", "false");
  await expect(nodeBar).toHaveCount(0);
  await expect(nodePanel.getByText("No node runs match these filters", { exact: true })).toBeVisible();
  await expect(nodeRow).toHaveCount(0);
  expectNoEarlyFlicker(await readProbe(page));

  await nodePanel.getByLabel("Status filter").click();
  await expect(page.getByRole("listbox").last()).toBeVisible();
  nodeHold.arm();
  await page.evaluate(() => {
    const probe = (window as unknown as { __runsProbe: Probe }).__runsProbe;
    probe.start = performance.now();
    probe.skeleton = 0;
    probe.earlySpinner = 0;
    probe.earlyBar = 0;
    probe.spinner = 0;
    probe.bars = 0;
    const option = document.querySelector<HTMLElement>('[role="option"][data-value="failed"]');
    if (!option) throw new Error("Failed status option is not open");
    option.click();
  });
  await expect.poll(() => nodeHold.isHolding()).toBe(true);
  await expect(nodePanel.getByText("No node runs match these filters", { exact: true })).toBeVisible();
  await expect(nodeBar).toBeVisible({ timeout: 2_000 });
  expectNoEarlyFlicker(await readProbe(page));
  nodeHold.release();
  await expect(nodeCard).toHaveAttribute("aria-busy", "false");
  await expect(nodeRow).toBeVisible();
  expectNoEarlyFlicker(await readProbe(page));

  await page.getByRole("tab", { name: "Task Runs" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs\\?tab=task-runs&dag_id=${dagId}$`));
  await expect(taskPanel).toBeVisible();
  await expect(taskPanel).toHaveAttribute("data-e2e-kept", "task-runs");
  await expect(runLink).toBeVisible();
  expect(rscRequests).toEqual([]);

  const finalProbe = await readProbe(page);
  expect(finalProbe.skeletonTotal).toBe(0);
  expect(finalProbe.earlyBarTotal).toBe(0);
  expect(finalProbe.earlySpinnerTotal).toBe(0);
  expect(dagId).not.toBe(otherDagId);
});

test("Tasks and History show full-year single-line times and numeric IDs without #", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const taskName = `E2E history polish ${stamp}`;
  const dagId = await createTask(page, taskName);
  const runId = await triggerAndWait(page, dagId);

  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  const explorer = page.locator('aside[aria-label="Task explorer"]');
  await explorer.getByRole("link", { name: taskName, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}$`));
  await expect(page.getByText(`task ${dagId}`, { exact: true }).first()).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText(`task #${dagId}`)).toHaveCount(0);

  await page.getByRole("tab", { name: "History" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=history$`));
  const history = page.locator('[data-workspace-tab="history"]');
  await expect(history).toBeVisible({ timeout: 20_000 });
  const runCell = history.getByRole("cell", { name: String(runId), exact: true });
  await expect(runCell).toBeVisible({ timeout: 20_000 });
  const historyRow = runCell.locator("xpath=ancestor::tr");
  await expect(runCell).toHaveText(String(runId));
  await expect(historyRow).not.toContainText(`#${runId}`);
  const startedCell = historyRow.getByRole("cell").nth(3);
  await expectSingleLineTimestamp(startedCell, FULL_TIMESTAMP);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible({
    timeout: 20_000,
  });
  const search = page.getByLabel("Search tasks");
  await expect(search).toBeVisible({ timeout: 20_000 });
  await search.fill(taskName);
  const dashboardTask = page.getByTestId("dashboard-task").filter({ hasText: taskName });
  await expect(dashboardTask).toBeVisible({ timeout: 20_000 });
  await expect(dashboardTask.getByText(`last run ${runId}`)).toBeVisible();
  await expect(dashboardTask.getByText(`last run #${runId}`)).toHaveCount(0);
});
