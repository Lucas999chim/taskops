import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("LDAP user or local admin").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
}

/** Two executable nodes hang off start and run at the same time. */
function parallelDefinition() {
  const node = (id: string, operator: string, command?: string) => ({
    id,
    display_name: id,
    operator,
    config: command ? { command } : {},
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 0, y: 0 },
  });
  return {
    nodes: [
      node("start", "start"),
      node("left", "bash", "sleep 6"),
      node("right", "bash", "sleep 6"),
      node("end", "start"),
    ],
    edges: [
      { source: "start", target: "left" },
      { source: "start", target: "right" },
      { source: "left", target: "end" },
      { source: "right", target: "end" },
    ],
    variables: [],
  };
}

test("node mode shows Running N / M and executes a parallel DAG", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const name = `E2E node parallel ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 10 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const definition = parallelDefinition();
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition },
  });
  expect(version.status()).toBe(201);

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  // CI starts the stack with NODE_LEVEL_CONCURRENCY=1. If a local run has the
  // flag off, the run is sequential and this UI check does not apply.
  let nodeMode = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const body = await (await page.request.get(`/api/runs/${runId}`)).json();
    nodeMode = body.node_mode === true;
    if (nodeMode) break;
    await page.waitForTimeout(200);
  }
  test.skip(!nodeMode, "NODE_LEVEL_CONCURRENCY is off for this stack");

  await page.goto(`/runs/${runId}`);
  await expect(page.getByText(/Running 2 \/ \d+/)).toBeVisible({ timeout: 20_000 });

  const running = await (await page.request.get(`/api/runs/${runId}`)).json();
  expect(running.running_nodes).toBe(2);
  expect(running.control_nodes).toBe(2);
  const runningNodes = new Map(
    (running.attempts as Array<Record<string, unknown>>).map((row) => [row.node_id, row]),
  );
  expect(runningNodes.get("start")).toMatchObject({ node_class: "control" });
  expect(runningNodes.get("left")).toMatchObject({ node_class: "executable", retry_index: 0 });
  expect(runningNodes.get("left")).not.toHaveProperty("lease_owner");

  // Wait for the run itself to finish. Do not key off a node's "Succeeded"
  // label: control nodes such as Start complete as soon as they are reached,
  // while the two executable nodes are still running.
  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 40_000 },
    )
    .toBe("success");
  const final = await (await page.request.get(`/api/runs/${runId}`)).json();
  expect(final.status).toBe("success");
  expect(final.running_nodes).toBe(0);
  await expect(page.getByText("Succeeded").first()).toBeVisible();
});
