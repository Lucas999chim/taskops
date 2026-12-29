import { expect, test, type APIResponse, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function logSearchDefinition(command: string) {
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
        id: "work",
        display_name: "work-step",
        operator: "bash",
        config: { command },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "work" }],
    variables: [],
  };
}

async function waitForRun(page: Page, runId: number, want: string) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const body = (await json(await page.request.get(`/api/runs/${runId}`))) as {
      status: string;
    };
    if (body.status === want) return;
    if (body.status === "failed" || body.status === "cancelled") {
      throw new Error(`run ${runId} ended ${body.status}, wanted ${want}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`run ${runId} did not reach ${want}`);
}

async function createFailedRun(page: Page, command?: string) {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  // Build the searched tokens from pieces (%s and ${W}) so the echoed
  // command line in the log does not contain them as literal substrings.
  const defaultCommand = [
    "W=need",
    "printf 'alpha-%s-line\\n' ok",
    'printf "beta-${W}le one\\n"',
    "printf 'gamma-%s-line\\n' ok",
    'printf "beta-${W}le two and NE${W}LE three\\n"',
    "printf 'delta-%s-line\\n' ok",
    "echo 'Traceback (most recent call last):' >&2",
    "echo 'child failed with exit code 3' >&2",
    "exit 1",
  ].join("; ");
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E log search ${suffix}`, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition: logSearchDefinition(command ?? defaultCommand) },
    }),
  );
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await waitForRun(page, runId, "failed");
  return { dagId, runId };
}

async function exerciseLogSearch(scope: Locator) {
  const input = scope.getByTestId("log-search-input");
  const count = scope.getByTestId("log-search-count");
  await expect(input).toBeVisible();
  await expect(count).toHaveText("0 / 0");

  await input.fill("needle");
  await expect(count).toHaveText("1 / 3");
  await expect(scope.locator("mark.log-match")).toHaveCount(3);
  await expect(scope.locator('mark.log-match[data-log-match-active="true"]')).toHaveText(
    "needle",
  );

  await scope.getByRole("button", { name: "Next", exact: true }).click();
  await expect(count).toHaveText("2 / 3");
  await expect(scope.locator('mark.log-match[data-log-match-active="true"]')).toHaveText(
    "needle",
  );
  await scope.getByRole("button", { name: "Prev", exact: true }).click();
  await expect(count).toHaveText("1 / 3");

  await input.press("Enter");
  await expect(count).toHaveText("2 / 3");
  await input.press("Shift+Enter");
  await expect(count).toHaveText("1 / 3");

  // Errors only hides non-error lines and selects the first error row.
  await input.fill("");
  await expect(count).toHaveText("0 / 0");
  await scope.getByRole("button", { name: "Errors only", exact: true }).click();
  const errorRows = scope.locator("[data-log-line]");
  await expect(errorRows).toHaveCount(3);
  await expect(errorRows.first()).toContainText("Traceback (most recent call last):");
  await expect(errorRows.first()).toHaveAttribute("data-log-error-active", "true");
  await expect(scope.locator(".attempt-log").last()).not.toContainText("alpha-ok-line");

  await scope.getByRole("button", { name: "Next error", exact: true }).click();
  await expect(scope.locator('[data-log-error-active="true"]')).toContainText(
    "child failed with exit code 3",
  );
  await scope.getByRole("button", { name: "Next error", exact: true }).click();
  await expect(scope.locator('[data-log-error-active="true"]')).toContainText(
    "bash exited with code 1",
  );

  // Editing or clearing the keyword keeps the active error highlight; a query
  // with zero matches clears it.
  await input.fill("failed");
  await expect(count).toHaveText("1 / 1");
  await expect(scope.locator('[data-log-error-active="true"]')).toContainText(
    "bash exited with code 1",
  );
  await input.fill("");
  await expect(count).toHaveText("0 / 0");
  await expect(scope.locator('[data-log-error-active="true"]')).toContainText(
    "bash exited with code 1",
  );
  await input.fill("zz-no-such-token");
  await expect(count).toHaveText("0 / 0");
  await expect(scope.locator('[data-log-error-active="true"]')).toHaveCount(0);
  await input.fill("");

  await scope.getByRole("button", { name: "Errors only", exact: true }).click();
  await expect(scope.getByRole("button", { name: "Errors only", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(scope.locator(".attempt-log").last()).toContainText("alpha-ok-line");
}

test("run detail log console searches keywords and jumps to errors", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { runId } = await createFailedRun(page);

  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
    timeout: 30_000,
  });
  await page.locator(".react-flow__node").filter({ hasText: "work-step" }).click();
  const consoleBody = page.locator(".run-console__body");
  await expect(consoleBody).toContainText("beta-needle one", { timeout: 20_000 });

  await exerciseLogSearch(page.locator(".run-console"));
});

test("run detail reload then re-clicking the same node keeps its log instead of Reading log", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { runId } = await createFailedRun(page);

  await page.goto(`/runs/${runId}`);
  const workNode = page.locator(".react-flow__node").filter({ hasText: "work-step" });
  await expect(workNode).toBeVisible({ timeout: 30_000 });
  await workNode.click();
  const consoleLog = page.locator(".run-console__log");
  await expect(consoleLog).toContainText("beta-needle one", { timeout: 20_000 });
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}\\?.*node=work`));
  await expect(page).toHaveURL(new RegExp(`attempt=\\d+`));

  // Reload the deep link, wait for the log to stream again, then click the same node.
  await page.reload();
  await expect(consoleLog).toContainText("beta-needle one", { timeout: 20_000 });
  await expect(workNode).toBeVisible({ timeout: 30_000 });
  await workNode.click();
  await expect(consoleLog).toContainText("beta-needle one", { timeout: 20_000 });
  await expect(page.getByText("Reading log")).toHaveCount(0);
  await expect(consoleLog).not.toHaveText(/^\s*Reading log\s*$/);
});

test("run detail log console keeps the last line visible when pinned to the bottom", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const longCommand = [
    "i=0",
    "while [ $i -lt 100 ]; do i=$((i+1)); printf 'filler-%03d\\n' \"$i\"; done",
    "echo 'Traceback (most recent call last):' >&2",
    "echo 'child failed with exit code 3' >&2",
    "exit 1",
  ].join("; ");
  const { runId } = await createFailedRun(page, longCommand);

  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
    timeout: 30_000,
  });
  await page.locator(".react-flow__node").filter({ hasText: "work-step" }).click();
  const log = page.locator(".run-console__log");
  await expect(log).toContainText("filler-100", { timeout: 20_000 });
  await expect(log).toContainText("bash exited with code 1", { timeout: 20_000 });

  for (const viewport of [
    { width: 1440, height: 960 },
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const metrics = await log.evaluate((node) => {
      const logEl = node as HTMLElement;
      const body = logEl.closest(".run-console__body") as HTMLElement;
      logEl.scrollTop = logEl.scrollHeight;
      logEl.dispatchEvent(new Event("scroll"));
      const lines = logEl.querySelectorAll("[data-log-line]");
      const last = lines[lines.length - 1] as HTMLElement;
      const bodyRect = body.getBoundingClientRect();
      const logRect = logEl.getBoundingClientRect();
      const lastRect = last.getBoundingClientRect();
      return {
        bodyClientHeight: body.clientHeight,
        bodyScrollHeight: body.scrollHeight,
        logBottom: logRect.bottom,
        bodyBottom: bodyRect.bottom,
        logTop: logRect.top,
        lastTop: lastRect.top,
        lastBottom: lastRect.bottom,
        lastHeight: lastRect.height,
        lastText: last.textContent ?? "",
      };
    });
    const label = `${viewport.width}x${viewport.height} ${JSON.stringify(metrics)}`;
    // Only the log viewport scrolls; the console body must not overflow.
    expect(metrics.bodyScrollHeight, label).toBeLessThanOrEqual(metrics.bodyClientHeight + 1);
    expect(metrics.logBottom, label).toBeLessThanOrEqual(metrics.bodyBottom);
    // Pinned to the bottom, the final log line is fully inside the log viewport.
    expect(metrics.lastTop, label).toBeGreaterThanOrEqual(metrics.logTop);
    expect(metrics.lastBottom, label).toBeLessThanOrEqual(metrics.logBottom);
    expect(metrics.lastHeight, label).toBeGreaterThan(15);
  }
});

test("task workspace run logs searches keywords and jumps to errors", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { dagId, runId } = await createFailedRun(page);

  await page.goto(`/tasks/${dagId}`);
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: /^Actions for run / }).first().click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page.getByText(new RegExp(`^Run ${runId}$`))).toBeVisible();
  await page.getByRole("button", { name: "Expand all" }).click();
  const consoleSection = page.locator('section[aria-label="Run log console"]');
  await expect(consoleSection).toContainText("beta-needle one", { timeout: 20_000 });

  await exerciseLogSearch(consoleSection);
});
