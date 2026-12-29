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

function targetDefinition() {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [{ name: "label", type: "string", required: false }],
        position: { x: 40, y: 120 },
      },
      {
        id: "work",
        display_name: "Child Work",
        operator: "bash",
        config: { command: "true" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "work" }],
    variables: [],
  };
}

function parentDefinition(targetId: number) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [{ name: "label", type: "string", required: true }],
        position: { x: 40, y: 120 },
      },
      {
        id: "fire",
        display_name: "Trigger Child",
        operator: "trigger_task",
        config: {
          target_dag_id: String(targetId),
          inputs: '{"label": "{{ input.label }}"}',
          wait_for_completion: true,
          poke_interval_seconds: 5,
          on_conflict: "fail",
          propagate_failure: true,
          timeout_seconds: 120,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "fire" }],
    variables: [],
  };
}

test("Trigger Task shows in the designer and Run Detail links parent and child runs", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);

  const createdTarget = await page.request.post("/api/dags", {
    data: { name: `E2E trigger child ${Date.now()}`, concurrency: 2 },
  });
  expect(createdTarget.status()).toBe(201);
  const targetId = (await createdTarget.json()).id as number;
  const publishedTarget = await page.request.post(`/api/dags/${targetId}/versions`, {
    data: { definition: targetDefinition() },
  });
  expect(publishedTarget.status()).toBe(201);

  const createdParent = await page.request.post("/api/dags", {
    data: { name: `E2E trigger parent ${Date.now()}`, concurrency: 2 },
  });
  expect(createdParent.status()).toBe(201);
  const parentId = (await createdParent.json()).id as number;
  const publishedParent = await page.request.post(`/api/dags/${parentId}/versions`, {
    data: { definition: parentDefinition(targetId) },
  });
  expect(publishedParent.status()).toBe(201);

  // The designer exposes the Trigger Task inspector fields.
  await page.goto(`/tasks/${parentId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.locator(".react-flow__node").filter({ hasText: "Trigger Child" }).click();
  const inspector = page.locator("#design-inspector");
  await expect(inspector).toContainText("Trigger Task");
  await expect(inspector.locator('[data-field="target_dag_id"]')).toBeVisible();
  await expect(inspector.getByTestId("trigger-structured-inputs")).toBeVisible();
  await expect(inspector.locator('input[aria-label="label"]')).toHaveValue("{{ input.label }}");
  await inspector.getByTestId("trigger-inputs-mode-toggle").click();
  await expect(inspector.locator('[data-field="inputs"] textarea')).toHaveValue(
    '{"label": "{{ input.label }}"}',
  );
  await inspector.getByTestId("trigger-inputs-mode-toggle").click();
  await expect(inspector.locator('input[aria-label="label"]')).toHaveValue("{{ input.label }}");
  await expect(inspector.locator('[data-field="wait_for_completion"] [role="switch"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(inspector.locator('[data-field="poke_interval_seconds"] input')).toHaveValue("5");
  await expect(inspector.locator('[data-field="on_conflict"]')).toBeVisible();
  await expect(inspector.locator('[data-field="propagate_failure"]')).toBeVisible();

  // Trigger the parent; the worker queues a formal child run.
  const triggered = await page.request.post(`/api/dags/${parentId}/trigger`, {
    data: { inputs: { label: "e2e" } },
  });
  expect(triggered.status()).toBe(201);
  const parentRunId = (await triggered.json()).id as number;

  await page.goto(`/runs/${parentRunId}`);
  const triggeredLink = page.locator('[data-testid^="triggered-run-link-"]').first();
  await expect(triggeredLink).toBeVisible({ timeout: 30_000 });
  await expect(triggeredLink).toContainText("Triggered Run #");
  const childRunId = Number((await triggeredLink.textContent())?.replace(/\D/g, ""));
  expect(Number.isInteger(childRunId) && childRunId > 0).toBe(true);

  // The child run payload exposes the lineage and its resolved input.
  const childBody = await (await page.request.get(`/api/runs/${childRunId}`)).json();
  expect(childBody.parent_run_id).toBe(parentRunId);
  expect(childBody.trigger_depth).toBe(1);
  expect(childBody.triggered_by).toBe(`task:${parentId}:run:${parentRunId}`);
  const childInputs = Object.fromEntries(
    (childBody.inputs as Array<{ name: string; value?: string }>)
      .filter((row) => typeof row.value === "string")
      .map((row) => [row.name, row.value]),
  );
  expect(childInputs.label).toBe("e2e");

  // Follow the parent run's link to the child, then the Parent Run badge back.
  await triggeredLink.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${childRunId}$`));
  const parentBadge = page.getByTestId("parent-run-link");
  await expect(parentBadge).toBeVisible();
  await expect(parentBadge).toContainText(`Parent Run #${parentRunId}`);
  await parentBadge.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${parentRunId}$`));

  // Hovering the trigger_task node also offers the child-run link.
  await expect(page.getByTestId("trigger-child-fire")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("snapshot-node-fire").hover();
  await expect(page.getByTestId("snapshot-triggered-run-link")).toBeVisible();

  // Wait until the parent run completes after its short poke interval.
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
    timeout: 40_000,
  });

  // The guide carries the Trigger Task documentation.
  await page.goto("/operator-guide?operator=trigger_task");
  const guide = page.getByTestId("guide-operator-detail");
  await expect(guide).toContainText("Trigger Task");
  await guide.getByTestId("guide-notes-limits").locator("summary").click();
  await expect(guide).toContainText("5 hops");
  await expect(guide).toContainText("independent");
});
