import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function flakyDefinition(marker: string) {
  const command =
    `f=${marker}; c=$(cat "$f" 2>/dev/null || echo 0); c=$((c+1)); ` +
    `echo "$c" > "$f"; [ "$c" -gt 1 ]`;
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
        id: "flaky",
        display_name: "Flaky",
        operator: "bash",
        config: { command },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "flaky" }],
    variables: [],
  };
}

test("Designer persists retry delay/backoff and Run Detail shows the retry wait", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E retry backoff ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: {
      definition: flakyDefinition(`/tmp/e2e-retry-backoff-${Date.now()}`),
    },
  });
  expect(draft.status()).toBe(200);

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Flaky" }).click();
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();

  const inspector = page.locator("#design-inspector");
  const retries = inspector.locator('[data-field="max_retries"] input');
  const delay = inspector.locator('[data-field="retry_delay_seconds"] input');
  const backoff = inspector.locator(
    '[data-field="retry_exponential_backoff"] [role="switch"]',
  );
  await expect(delay).toBeDisabled();
  await expect(backoff).toBeDisabled();

  await retries.fill("2");
  await retries.press("Tab");
  await expect(delay).toBeEnabled();
  await expect(backoff).toBeDisabled();
  await delay.fill("5");
  await delay.press("Tab");
  await expect(delay).toHaveValue("5");
  await expect(backoff).toBeEnabled();
  await backoff.check();
  await expect(backoff).toBeChecked();

  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();

  // Reload the Designer: the retry settings must survive the draft round-trip.
  await page.reload();
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Flaky" }).click();
  await page.locator("#design-inspector").getByRole("tab", { name: "Advanced" }).click();
  await expect(retries).toHaveValue("2");
  await expect(delay).toHaveValue("5");
  await expect(backoff).toBeChecked();

  await page.getByRole("button", { name: "Publish version" }).click();
  const publishDialog = page.getByRole("dialog");
  await expect(publishDialog).toBeVisible();
  await publishDialog.getByRole("button", { name: /^Publish v\d+$/ }).click();
  await expect(page.getByText(/^Published v\d+$/)).toBeVisible();

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  const wait = page.getByTestId("retry-backoff-wait");
  await expect(wait).toBeVisible({ timeout: 20_000 });
  await expect(wait).toContainText("Retry backoff");
  await expect(wait).toContainText("Flaky");
  await expect(wait).toContainText("Waiting 5s before retry 2/3");
  await expect(wait).toContainText("scheduled wake");

  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
    timeout: 30_000,
  });
  await expect(wait).toHaveCount(0);
});
