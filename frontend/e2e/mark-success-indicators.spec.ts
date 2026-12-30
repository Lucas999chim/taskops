import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const CLEAR_CONFIRM_TEXT = "I understand there is no automatic rollback, and I confirm.";

async function signIn(page: Page, username = USERNAME, password = PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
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

async function createTask(
  page: Page,
  name: string,
  definition: unknown,
  folderId?: number,
): Promise<{ dagId: number; versionId: number }> {
  const created = await page.request.post("/api/dags", {
    data: {
      name,
      concurrency: 2,
      ...(folderId ? { folder_id: folderId } : {}),
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition },
  });
  expect(version.status(), await version.text()).toBe(201);
  return { dagId, versionId: (await version.json()).id as number };
}

async function triggerAndWait(page: Page, dagId: number, versionId: number, wanted: string) {
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { dag_version_id: versionId, inputs: {} },
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = (await triggered.json()).id as number;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const body = await json(await page.request.get(`/api/runs/${runId}`));
    if (body.status === wanted) return runId;
    if (body.status === "failed" || body.status === "cancelled") {
      throw new Error(`run ${runId} ended ${body.status}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`run ${runId} did not reach ${wanted}`);
}

async function waitForRunStatus(page: Page, runId: number, wanted: string) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const body = await json(await page.request.get(`/api/runs/${runId}`));
    if (body.status === wanted) return body;
    await page.waitForTimeout(500);
  }
  throw new Error(`run ${runId} did not reach ${wanted}`);
}

test.describe("mark success indicators", () => {
  test("run-level mark keeps node states and renders a body-portal tooltip", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const { dagId, versionId } = await createTask(
      page,
      `E2E mark run indicators ${suffix}`,
      threeStepDefinition("exit 1"),
    );
    const runId = await triggerAndWait(page, dagId, versionId, "failed");

    await page.goto(`/runs/${runId}`);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await page.getByRole("button", { name: "Mark Run Success" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Mark Entire Run as Succeeded?");
    await expect(dialog).toContainText("Run status only");
    await expect(dialog).toContainText(
      "No nodes will be executed or queued. Use Mark Success on a node to mark that node individually.",
    );
    await dialog.getByRole("button", { name: "Mark Run Succeeded" }).click();
    await expect(page.getByText("Run status updated to Succeeded.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success");
    const summary = page.getByTestId("manual-mark-summary");
    await expect(summary).toContainText(`Marked by ${USERNAME} · `);

    // DAG cards keep their real failed/cancelled states under the marked run.
    const failedNode = page.locator('[data-testid="snapshot-node-n2"]');
    await expect(failedNode).toContainText(/Failed/);
    await expect(failedNode).not.toHaveAttribute("data-marked-success", "true");
    await expect(failedNode.getByTestId("manual-badge")).toHaveCount(0);
    const cancelledNode = page.locator('[data-testid="snapshot-node-n3"]');
    await expect(cancelledNode).toContainText(/Cancelled/);
    await expect(cancelledNode.getByTestId("manual-badge")).toHaveCount(0);

    // The Manual capsule tooltip renders through a fixed body portal, not inside
    // the badge's container.
    const headerBadge = page.getByTestId("run-status").getByTestId("manual-badge");
    await expect(headerBadge).toBeVisible();
    await headerBadge.hover();
    const tooltip = page.locator('body > [data-testid="manual-mark-tooltip"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(`Marked run success by ${USERNAME} · `);
    const portalStyle = await tooltip.evaluate((element) => {
      const style = window.getComputedStyle(element);
      return { position: style.position, parentIsBody: element.parentElement === document.body };
    });
    expect(portalStyle).toEqual({ position: "fixed", parentIsBody: true });

    const detail = await json(await page.request.get(`/api/runs/${runId}`));
    expect(detail.status).toBe("success");
    expect(detail.marked_success_by).toBe(USERNAME);
    expect(detail.marked_success_at).not.toBeNull();
    expect(detail.manual_marks.scope).toBe("run");
    expect(detail.manual_marks.is_marked_success).toBe(true);
    const n2Rows = detail.attempts.filter((row: { node_id: string | null }) => row.node_id === "n2");
    const n3Rows = detail.attempts.filter((row: { node_id: string | null }) => row.node_id === "n3");
    expect(n2Rows[n2Rows.length - 1].status).toBe("failed");
    expect(n3Rows[n3Rows.length - 1].status).toBe("cancelled");
    for (const row of [...n2Rows, ...n3Rows]) {
      expect(row.marked_success_by).toBeNull();
      expect(row.marked_success_at).toBeNull();
    }

    await page.reload();
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success");
    await expect(page.getByTestId("manual-mark-summary")).toContainText(`Marked by ${USERNAME}`);
  });

  test("node-level mark shows dashed green card, Manual badge, and per-node tooltip", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const { dagId, versionId } = await createTask(
      page,
      `E2E mark node indicators ${suffix}`,
      threeStepDefinition("exit 1"),
    );
    const runId = await triggerAndWait(page, dagId, versionId, "failed");

    await page.goto(`/runs/${runId}`);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await page.locator('[data-testid="snapshot-node-n2"]').click();
    await page.getByRole("button", { name: "Mark Success", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Node status only");
    await dialog.getByRole("button", { name: "Mark Node Succeeded" }).click();
    await expect(page.getByText("Node status updated to Succeeded.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Run stays failed because downstream n3 is still cancelled.
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed");
    const node = page.locator('[data-testid="snapshot-node-n2"]');
    await expect(node).toHaveAttribute("data-marked-success", "true");
    await expect(node).toHaveClass(/operator-node/);
    await expect(node).toHaveClass(/is-marked-success/);
    await expect(node).toContainText("Succeeded");
    await expect(node.getByTestId("manual-badge")).toBeVisible();
    const borderStyle = await node.evaluate((element) => window.getComputedStyle(element).borderStyle);
    expect(borderStyle).toBe("dashed");

    const nodeBadge = node.getByTestId("manual-badge");
    await nodeBadge.hover();
    const tooltip = page.locator('body > [data-testid="manual-mark-tooltip"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(`Marked by ${USERNAME} · `);
    await expect(page.getByTestId("manual-mark-summary")).toContainText(`Marked by ${USERNAME}`);

    const downstream = page.locator('[data-testid="snapshot-node-n3"]');
    await expect(downstream).toContainText(/Cancelled/);
    await expect(downstream).not.toHaveAttribute("data-marked-success", "true");

    const detail = await json(await page.request.get(`/api/runs/${runId}`));
    expect(detail.status).toBe("failed");
    expect(detail.manual_marks.scope).toBe("nodes");
    expect(detail.manual_marks.marked_nodes_count).toBe(1);
    expect(detail.manual_marks.actors).toEqual([USERNAME]);
    expect(detail.manual_marks.nodes).toEqual([
      {
        node_id: "n2",
        marked_by: USERNAME,
        marked_at: detail.manual_marks.latest_marked_at,
      },
    ]);
    const n2Rows = detail.attempts.filter((row: { node_id: string | null }) => row.node_id === "n2");
    expect(n2Rows[n2Rows.length - 1].status).toBe("success");
    expect(n2Rows[n2Rows.length - 1].marked_success_by).toBe(USERNAME);
  });

  test("Clear removes manual marks once the reopened node succeeds naturally", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const flag = `/tmp/mark-success-clear-${suffix}`;
    const command = `if [ -f ${flag} ]; then exit 0; else touch ${flag}; exit 1; fi`;
    const { dagId, versionId } = await createTask(
      page,
      `E2E mark clear indicators ${suffix}`,
      twoStepDefinition(command),
    );
    const runId = await triggerAndWait(page, dagId, versionId, "failed");

    await page.goto(`/runs/${runId}`);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await page.locator('[data-testid="snapshot-node-n2"]').click();
    await page.getByRole("button", { name: "Mark Success", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Mark Node Succeeded" }).click();
    await expect(page.getByText("Node status updated to Succeeded.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success");
    await expect(
      page.locator('[data-testid="snapshot-node-n2"]').getByTestId("manual-badge"),
    ).toBeVisible();

    const cleared = await page.request.post(`/api/runs/${runId}/clear`, {
      data: {
        confirm_text: CLEAR_CONFIRM_TEXT,
        cascade: true,
        node_id: "n2",
      },
    });
    const clearedBody = await json(cleared);
    expect(clearedBody.status).toBe("queued");
    expect(clearedBody.marked_success_by).toBeNull();
    expect(clearedBody.manual_marks.is_marked_success).toBe(false);
    await waitForRunStatus(page, runId, "success");

    await page.goto(`/runs/${runId}`);
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "success", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("manual-mark-summary")).toHaveCount(0);
    await expect(page.getByTestId("manual-badge")).toHaveCount(0);
    const node = page.locator('[data-testid="snapshot-node-n2"]');
    await expect(node).not.toHaveAttribute("data-marked-success", "true");
    await expect(node).toContainText("Succeeded");

    const detail = await json(await page.request.get(`/api/runs/${runId}`));
    expect(detail.marked_success_by).toBeNull();
    expect(detail.marked_success_at).toBeNull();
    expect(detail.manual_marks).toMatchObject({
      is_marked_success: false,
      scope: null,
      marked_nodes_count: 0,
      actors: [],
    });
    const n2Rows = detail.attempts.filter((row: { node_id: string | null }) => row.node_id === "n2");
    const latest = n2Rows[n2Rows.length - 1];
    expect(latest.marked_success_by).toBeNull();
    expect(latest.marked_success_at).toBeNull();
  });

  test("dashboard distinguishes Succeeded and Marked in KPIs, legend, dots and Last run", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const folderResponse = await page.request.post("/api/folders", {
      data: { name: `E2E mark indicators folder ${suffix}` },
    });
    expect(folderResponse.status(), await folderResponse.text()).toBe(201);
    const folderId = (await folderResponse.json()).id as number;
    const markedName = `E2E marked task ${suffix}`;
    const naturalName = `E2E natural task ${suffix}`;
    const markedTask = await createTask(
      page,
      markedName,
      twoStepDefinition("exit 1"),
      folderId,
    );
    const naturalTask = await createTask(
      page,
      naturalName,
      twoStepDefinition("true"),
      folderId,
    );
    const markedRunId = await triggerAndWait(page, markedTask.dagId, markedTask.versionId, "failed");
    const marked = await page.request.post(`/api/runs/${markedRunId}/mark-success`);
    expect(marked.status(), await marked.text()).toBe(200);
    await triggerAndWait(page, naturalTask.dagId, naturalTask.versionId, "success");

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await chooseSelect(page.getByLabel("Folder filter"), String(folderId));
    const markedRow = page.getByTestId("dashboard-task").filter({ hasText: markedName });
    const naturalRow = page.getByTestId("dashboard-task").filter({ hasText: naturalName });
    await expect(markedRow).toBeVisible({ timeout: 30_000 });
    await expect(naturalRow).toBeVisible();

    await expect(page.getByTestId("kpi-total-runs")).toContainText("2 succeeded · 1 marked");
    await expect(page.getByTestId("legend-succeeded")).toContainText("Succeeded");
    await expect(page.getByTestId("legend-succeeded").locator("[data-ring]")).toHaveCount(0);
    const markedLegend = page.getByTestId("legend-marked");
    await expect(markedLegend).toContainText("Marked");
    await expect(markedLegend.locator('[data-ring="true"]')).toBeVisible();

    // Task success rate marks the manual subset; Last run shows Manual badge.
    await expect(markedRow.getByTestId("dashboard-task-marked")).toContainText("1 marked");
    await expect(markedRow.getByTestId("manual-badge")).toBeVisible();
    const markedDot = markedRow.locator(`a[href="/runs/${markedRunId}"]`);
    await expect(markedDot).toHaveAttribute("data-marked-success", "true");
    await expect(markedDot).toHaveAttribute(
      "title",
      `#${markedRunId} · Succeeded (Marked by ${USERNAME})`,
    );
    const dotStyle = await markedDot.getAttribute("style");
    expect(dotStyle).toContain("box-shadow");

    const naturalDot = naturalRow.locator("a[data-marked-success]");
    await expect(naturalDot).toHaveCount(0);
    await expect(naturalRow.getByTestId("manual-badge")).toHaveCount(0);
    await expect(naturalRow.getByTestId("dashboard-task-marked")).toHaveCount(0);

    // The marked run is no longer listed under recent issues.
    await expect(page.getByTestId("dashboard-issue").filter({ hasText: markedName })).toHaveCount(0);

    // Hovering Last run's Manual capsule still uses the fixed body portal.
    await markedRow.getByTestId("manual-badge").hover();
    const tooltip = page.locator('body > [data-testid="manual-mark-tooltip"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(`Marked run success by ${USERNAME} · `);
  });

  test("Task Runs and Node Runs show the Manual badge for marked success", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const { dagId, versionId } = await createTask(
      page,
      `E2E mark lists indicators ${suffix}`,
      twoStepDefinition("exit 1"),
    );
    const runId = await triggerAndWait(page, dagId, versionId, "failed");
    const marked = await page.request.post(`/api/runs/${runId}/nodes/n2/mark-success`);
    expect(marked.status(), await marked.text()).toBe(200);
    expect((await marked.json()).status).toBe("success");

    // The widened Status column with a Manual badge still fits the nine-column
    // table at 1280px without horizontal scrolling.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/runs?tab=task-runs&dag_id=${dagId}`);
    const taskRunRow = page.getByRole("row").filter({ hasText: String(runId) }).filter({
      hasText: "Succeeded",
    });
    await expect(taskRunRow.first()).toBeVisible({ timeout: 30_000 });
    const manualBadge = taskRunRow.first().getByTestId("manual-badge");
    await expect(manualBadge).toBeVisible();
    const sizes = await page
      .getByRole("tabpanel", { name: "Task Runs" })
      .locator('[data-slot="table-container"]')
      .evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
    expect(sizes.scrollWidth, "Task Runs table horizontal overflow").toBeLessThanOrEqual(
      sizes.clientWidth + 1,
    );
    const cellBox = await taskRunRow
      .first()
      .getByRole("cell")
      .first()
      .boundingBox();
    const badgeBox = await manualBadge.boundingBox();
    expect(cellBox).not.toBeNull();
    expect(badgeBox).not.toBeNull();
    expect(badgeBox!.x).toBeGreaterThanOrEqual(cellBox!.x - 1);
    expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(cellBox!.x + cellBox!.width + 1);
    await manualBadge.hover();
    const taskTooltip = page.locator('body > [data-testid="manual-mark-tooltip"]');
    await expect(taskTooltip).toBeVisible();
    await expect(taskTooltip).toContainText(`Marked by ${USERNAME} · `);

    await page.goto(`/runs?tab=node-runs&dag_id=${dagId}`);
    const nodeRow = page.getByRole("row").filter({ hasText: "say-hi" }).filter({
      hasText: "Succeeded",
    });
    await expect(nodeRow.first()).toBeVisible({ timeout: 30_000 });
    await expect(nodeRow.first().getByTestId("manual-badge")).toBeVisible();
    await nodeRow.first().getByTestId("manual-badge").hover();
    const nodeTooltip = page.locator('body > [data-testid="manual-mark-tooltip"]');
    await expect(nodeTooltip).toBeVisible();
    await expect(nodeTooltip).toContainText(`Marked by ${USERNAME} · `);
    const naturalStartRow = page.getByRole("row").filter({ hasText: "Start" }).filter({
      hasText: "Succeeded",
    });
    await expect(naturalStartRow.first()).toBeVisible();
    await expect(naturalStartRow.first().getByTestId("manual-badge")).toHaveCount(0);
  });
});
