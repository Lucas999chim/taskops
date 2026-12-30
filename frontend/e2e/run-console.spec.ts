import { expect, test, type APIResponse, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username = USERNAME, password = PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function logOut(page: Page) {
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

async function createViewer(page: Page, username: string) {
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
}

async function grantTaskViewer(page: Page, dagId: number, username: string) {
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const viewerRole = roles.find((row) => row.name === "Viewer");
  expect(viewerRole, "Viewer role").toBeTruthy();
  const current = (await json(await page.request.get(`/api/dags/${dagId}/acls`))) as {
    entries: Array<Record<string, unknown>>;
  };
  await json(
    await page.request.put(`/api/dags/${dagId}/acls`, {
      data: {
        entries: [
          ...current.entries.map((entry) => ({
            subject_type: entry.subject_type,
            subject_id: entry.subject_id,
            role_id: entry.role_id,
            effect: entry.effect,
          })),
          {
            subject_type: "user",
            subject_id: username,
            role_id: viewerRole!.id,
            effect: "allow",
          },
        ],
      },
    }),
  );
}

function twoStepDefinition(command: string) {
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
        display_name: "say-hi",
        operator: "bash",
        config: { command },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

function threeStepDefinition(command: string) {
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
        display_name: "fail-step",
        operator: "bash",
        config: { command },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
      {
        id: "n3",
        display_name: "after-fail",
        operator: "bash",
        config: { command: "echo downstream" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 680, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "n2" },
      { source: "n2", target: "n3" },
    ],
    variables: [],
  };
}

async function createPublishedTask(
  page: Page,
  command: string,
  definition = twoStepDefinition(command),
) {
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E phase2 run ${Date.now()}`, concurrency: 2 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition },
  });
  expect(version.status()).toBe(201);
  const versionBody = (await version.json()) as { id: number };
  return { dagId, versionId: versionBody.id };
}

async function waitForRun(page: Page, runId: number, want: string) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const body = await (await page.request.get(`/api/runs/${runId}`)).json();
    if (body.status === want) return body;
    if (body.status === "failed" || body.status === "cancelled") {
      throw new Error(`run ${runId} ended ${body.status}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`run ${runId} did not reach ${want}`);
}

test("run detail opens logs and XCom in a resizable bottom console", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(page, "echo hello-from-phase2");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("tab", { name: "Attempt Logs" })).toBeVisible();
  // Runs open with the Log Console expanded by default.
  await expect(page.locator(".run-console")).toHaveClass(/is-open/);
  await expect(page.locator(".run-console__body")).toBeVisible();
  await expect(page.getByRole("button", { name: "Collapse console" })).toBeVisible();

  // Clicking a node switches the console to that node without hiding the DAG.
  await waitForRun(page, runId, "success");
  await page.reload();
  await page.locator(".react-flow__node").filter({ hasText: "say-hi" }).click();

  await expect(page.locator(".run-console__title")).toContainText("say-hi");
  await expect(page.locator(".run-console__log")).toContainText("hello-from-phase2", {
    timeout: 15_000,
  });

  await page.getByRole("tab", { name: "XCom Output" }).click();
  await expect(page.locator(".run-console__body")).toContainText(/no XCom/, {
    timeout: 10_000,
  });

  await page.getByRole("button", { name: "Collapse console" }).click();
  await expect(page.getByRole("button", { name: "Expand console" })).toBeVisible();
  await expect(page.locator(".run-console__body")).toHaveCount(0);
});

test("cancel confirmation explains what happens to running and queued nodes", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(page, "sleep 30");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByText(
      "Completed nodes keep their outputs. Running nodes will be terminated immediately, and queued downstream nodes will not start.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel run" }).click();
  await expect(page.getByText("Run cancelled")).toBeVisible({ timeout: 20_000 });
});

test("Mark Success marks a failed node and finishes the run", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(page, "exit 1");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
    timeout: 30_000,
  });
  await page.locator(".react-flow__node").filter({ hasText: "say-hi" }).click();

  const mark = page.getByRole("button", { name: "Mark Success" });
  await expect(mark).toBeEnabled();
  await mark.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText('Mark "say-hi" as Succeeded?');
  await expect(dialog).toContainText(
    "Updates this node's status to Succeeded and records an audit entry.",
  );
  await expect(dialog).toContainText("Node status only");
  await expect(dialog).toContainText(
    "No execution is triggered. To run downstream nodes, clear them manually.",
  );
  await dialog.getByRole("button", { name: "Mark Node Succeeded" }).click();

  await expect(page.getByText("Node status updated to Succeeded.")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
    timeout: 20_000,
  });
  await expect(dialog).toHaveCount(0);

  const detail = await (await page.request.get(`/api/runs/${runId}`)).json();
  expect(detail.status).toBe("success");
  const node = detail.attempts.find(
    (row: { node_id: string | null }) => row.node_id === "n2",
  );
  expect(node.status).toBe("success");
  expect(node.read_only).toBe(true);
  expect(node.marked_success_by).toBe(USERNAME);
  expect(node.marked_success_at).not.toBeNull();
  expect(detail.manual_marks.is_marked_success).toBe(true);
  expect(detail.manual_marks.scope).toBe("nodes");
  expect(detail.manual_marks.actors).toContain(USERNAME);
});

test("node Mark Success is state-only and leaves downstream cancelled", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(
    page,
    "exit 1",
    threeStepDefinition("exit 1"),
  );

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  const failed = await waitForRun(page, runId, "failed");
  const before = failed.attempts.filter(
    (row: { node_id: string | null }) => row.node_id === "n3",
  );
  const downstreamBefore = before[before.length - 1];
  expect(downstreamBefore.status).toBe("cancelled");

  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
    timeout: 30_000,
  });
  const downstream = page.locator(".react-flow__node").filter({ hasText: "after-fail" });
  await expect(downstream.locator(".operator-node__status")).toContainText(/cancelled/i);
  await page.locator(".react-flow__node").filter({ hasText: "fail-step" }).click();
  await page.getByRole("button", { name: "Mark Success" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(
    "No execution is triggered. To run downstream nodes, clear them manually.",
  );
  await dialog.getByRole("button", { name: "Mark Node Succeeded" }).click();
  await expect(page.getByText("Node status updated to Succeeded.")).toBeVisible({
    timeout: 20_000,
  });

  const detail = await (await page.request.get(`/api/runs/${runId}`)).json();
  expect(detail.status).toBe("failed");
  const upstream = detail.attempts.filter(
    (row: { node_id: string | null }) => row.node_id === "n2",
  );
  expect(upstream[upstream.length - 1].status).toBe("success");
  const downstreamAfter = detail.attempts.filter(
    (row: { node_id: string | null }) => row.node_id === "n3",
  );
  expect(downstreamAfter).toHaveLength(1);
  expect(downstreamAfter[0].id).toBe(downstreamBefore.id);
  expect(downstreamAfter[0].status).toBe("cancelled");
  expect(detail.attempts.some((row: { status: string }) => row.status === "queued")).toBe(false);

  // Clear is the explicit step that queues the downstream node.
  const cleared = await page.request.post(`/api/runs/${runId}/clear`, {
    data: {
      confirm_text: "I understand there is no automatic rollback, and I confirm.",
      cascade: true,
      node_id: "n3",
      node_ids: ["n3"],
    },
  });
  expect(cleared.status()).toBe(200);
  const finished = await waitForRun(page, runId, "success");
  expect(finished.status).toBe("success");
});

test("Mark Run Success marks only the run and preserves node states", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { dagId, versionId } = await createPublishedTask(
    page,
    "exit 1",
    threeStepDefinition("exit 1"),
  );

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await waitForRun(page, runId, "failed");

  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("button", { name: "Mark Run Success" })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Mark Run Success" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Mark Entire Run as Succeeded?");
  await expect(dialog).toContainText(
    "Marks this run as Succeeded and records an audit entry. Every node keeps its current status and attempts, including Failed, Cancelled, and Succeeded nodes.",
  );
  await expect(dialog).toContainText("Run status only");
  await expect(dialog).toContainText(
    "No nodes will be executed or queued. Use Mark Success on a node to mark that node individually.",
  );
  await dialog.getByRole("button", { name: "Mark Run Succeeded" }).click();
  await expect(page.getByText("Run status updated to Succeeded.")).toBeVisible({
    timeout: 20_000,
  });

  const detail = await (await page.request.get(`/api/runs/${runId}`)).json();
  expect(detail.status).toBe("success");
  expect(detail.marked_success_by).toBe(USERNAME);
  expect(detail.marked_success_at).not.toBeNull();
  expect(detail.manual_marks.is_marked_success).toBe(true);
  expect(detail.manual_marks.scope).toBe("run");
  const n2 = detail.attempts.filter(
    (row: { node_id: string | null }) => row.node_id === "n2",
  );
  const n3 = detail.attempts.filter(
    (row: { node_id: string | null }) => row.node_id === "n3",
  );
  expect(n2[n2.length - 1].status).toBe("failed");
  expect(n3[n3.length - 1].status).toBe("cancelled");
  for (const row of [...n2, ...n3]) {
    expect(row.marked_success_by).toBeNull();
    expect(row.marked_success_at).toBeNull();
  }
  const placeholder = detail.attempts.filter(
    (row: { node_id: string | null }) => row.node_id === null,
  );
  expect(placeholder[placeholder.length - 1].status).toBe("success");
  expect(detail.attempts.some((row: { status: string }) => row.status === "queued")).toBe(false);

  await page.reload();
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
    timeout: 20_000,
  });
  await expect(page.getByTestId("manual-mark-summary")).toContainText(`Marked by ${USERNAME}`);
  const failNode = page.locator('[data-testid="snapshot-node-n2"]');
  await expect(failNode).toContainText(/failed/i);
  await expect(failNode).not.toHaveAttribute("data-marked-success", "true");
  const downstreamNode = page.locator('[data-testid="snapshot-node-n3"]');
  await expect(downstreamNode).toContainText(/cancelled/i);
  await expect(page.getByRole("button", { name: "Mark Run Success" })).toHaveCount(0);
});

test("Mark Success buttons stay hidden from a Viewer", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const { dagId, versionId } = await createPublishedTask(page, "exit 1");

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;
  await waitForRun(page, runId, "failed");

  const viewer = `e2e-run-viewer-${suffix}`;
  await createViewer(page, viewer);
  await grantTaskViewer(page, dagId, viewer);

  await logOut(page);
  await signIn(page, viewer, "secret123");
  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
    timeout: 30_000,
  });
  // Viewers lack task.view_dag: no canvas or node action bar at all.
  await expect(page.locator(".run-detail-canvas")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry from node" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Mark Success", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Mark Run Success" })).toHaveCount(0);
});
