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

async function createFailedRun(page: Page) {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  // Build the searched tokens from pieces (%s and ${W}) so the echoed
  // command line in the log does not contain them as literal substrings.
  const command = [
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
      data: { definition: logSearchDefinition(command) },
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
  await expect(page.locator("[data-status='failed']").first()).toBeVisible({
    timeout: 30_000,
  });
  await page.locator(".react-flow__node").filter({ hasText: "work-step" }).click();
  const consoleBody = page.locator(".run-console__body");
  await expect(consoleBody).toContainText("beta-needle one", { timeout: 20_000 });

  await exerciseLogSearch(page.locator(".run-console"));
});

test("task workspace run logs searches keywords and jumps to errors", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { dagId, runId } = await createFailedRun(page);

  await page.goto(`/tasks/${dagId}`);
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: "View logs" }).first().click();
  await expect(page.getByText(new RegExp(`^Run ${runId}$`))).toBeVisible();
  await page.getByRole("button", { name: "Expand all" }).click();
  const consoleSection = page.locator('section[aria-label="Run log console"]');
  await expect(consoleSection).toContainText("beta-needle one", { timeout: 20_000 });

  await exerciseLogSearch(consoleSection);
});
