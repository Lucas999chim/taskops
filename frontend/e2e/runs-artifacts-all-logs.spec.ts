import { expect, test, type APIResponse, type Browser, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function json(response: APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

async function signIn(page: Page, username: string, password: string) {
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
        const body = (await (await page.request.get(`/api/runs/${runId}`)).json()) as {
          status: string;
        };
        return body.status;
      },
      { timeout },
    )
    .toBe(want);
}

type SeededRun = {
  dagId: number;
  runId: number;
  suffix: string;
  secret: string;
};

async function seedAttributedRun(page: Page): Promise<SeededRun> {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const secret = `E2E_INPUT_SECRET_${suffix}`;
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E attributed run ${suffix}`, concurrency: 2 },
    }),
  );
  const dagId = created.id as number;
  const producer = [
    "import os, sys",
    "from pathlib import Path",
    "root = Path(os.environ['TASKOPS_RUN_DIR'])",
    "(root / 'data.csv').write_text('id,total\\n1,10\\n2,32\\n', encoding='utf-8')",
    "print('USER_OUTPUT_BUILD_REPORT')",
    "print('TECH_STDERR_ONLY_BUILD_REPORT', file=sys.stderr)",
  ].join("\n");
  const summarizer = [
    "import os, sys",
    "from pathlib import Path",
    "root = Path(os.environ['TASKOPS_RUN_DIR'])",
    "assert (root / 'data.csv').read_text(encoding='utf-8').startswith('id,total')",
    "(root / 'summary.csv').write_text('total\\n42\\n', encoding='utf-8')",
    "print('USER_OUTPUT_SUMMARIZE')",
    "print('TECH_STDERR_ONLY_SUMMARIZE', file=sys.stderr)",
  ].join("\n");
  const definition = {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [
          { name: "customer", type: "string", required: true },
          { name: "api_token", type: "string", required: true, sensitive: true },
        ],
        position: { x: 40, y: 120 },
      },
      {
        id: "build_report",
        display_name: "Build Report",
        operator: "python",
        config: { code: producer },
        position: { x: 280, y: 120 },
      },
      {
        id: "summarize",
        display_name: "Summarize",
        operator: "python",
        config: { code: summarizer },
        position: { x: 520, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "build_report" },
      { source: "build_report", target: "summarize" },
    ],
    variables: [],
  };
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition },
    }),
  );
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: { inputs: { customer: "Acme", api_token: secret } },
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = ((await triggered.json()) as { id: number }).id;
  await waitForRun(page, runId, "success");
  return { dagId, runId, suffix, secret };
}

test("run detail shows run inputs, all logs, node artifact scopes and history routes to the run", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const { dagId, runId, secret } = await seedAttributedRun(page);

  // API contract: every artifact names its producer and node_id filters the list.
  const listed = (await json(await page.request.get(`/api/runs/${runId}/artifacts`))) as {
    artifacts: Array<{
      path: string;
      producer_node_id: string | null;
      producer_node_name: string | null;
    }>;
  };
  const byPath = Object.fromEntries(listed.artifacts.map((row) => [row.path, row]));
  expect(Object.keys(byPath).sort()).toEqual(["data.csv", "summary.csv"]);
  expect(byPath["data.csv"].producer_node_id).toBe("build_report");
  expect(byPath["data.csv"].producer_node_name).toBe("Build Report");
  expect(byPath["summary.csv"].producer_node_id).toBe("summarize");
  expect(byPath["summary.csv"].producer_node_name).toBe("Summarize");
  const buildOnly = (await json(
    await page.request.get(`/api/runs/${runId}/artifacts?node_id=build_report`),
  )) as { artifacts: Array<{ path: string }> };
  expect(buildOnly.artifacts.map((row) => row.path)).toEqual(["data.csv"]);
  const summaryOnly = (await json(
    await page.request.get(`/api/runs/${runId}/artifacts?node_id=summarize`),
  )) as { artifacts: Array<{ path: string }> };
  expect(summaryOnly.artifacts.map((row) => row.path)).toEqual(["summary.csv"]);

  const artifactRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const url = new URL(request.url());
    if (url.pathname === `/api/runs/${runId}/artifacts`) {
      artifactRequests.push(url.search);
    }
  });
  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("heading", { name: `Run ${runId}` })).toBeVisible();
  await expect(page.getByTestId("run-canvas-hint")).toHaveText(
    "All logs below. Click a node to focus its logs, XCom and artifacts.",
  );

  // Run Inputs is a visible strip above the DAG and masks sensitive values.
  const inputs = page.getByTestId("run-inputs");
  await expect(inputs).toBeVisible();
  await expect(inputs).toContainText("Run Inputs");
  await expect(inputs).toContainText("customer");
  await expect(inputs).toContainText("Acme");
  await expect(inputs).toContainText("api_token");
  await expect(page.getByTestId("run-input-api_token")).toContainText("Hidden");
  await expect(page.locator("body")).not.toContainText(secret);
  const positions = await page.evaluate(() => {
    const inputsBox = document.querySelector('[data-testid="run-inputs"]')?.getBoundingClientRect();
    const canvasBox = document.querySelector(".run-detail-canvas")?.getBoundingClientRect();
    return {
      inputsBottom: inputsBox?.bottom ?? null,
      canvasTop: canvasBox?.top ?? null,
    };
  });
  expect(positions.inputsBottom).not.toBeNull();
  expect(positions.canvasTop).not.toBeNull();
  expect(positions.inputsBottom!).toBeLessThanOrEqual(positions.canvasTop! + 0.5);

  // Default state: All logs aggregated console plus the bottom artifact bar.
  const aggregated = page.getByRole("region", { name: "Run log console" });
  await expect(aggregated).toBeVisible();
  await expect(page.locator(".run-console__title")).toContainText("All logs");
  await expect(page.getByTestId("log-node-build_report")).toBeVisible();
  await expect(page.getByTestId("log-node-summarize")).toBeVisible();
  await expect(aggregated).toContainText("USER_OUTPUT_BUILD_REPORT");
  await expect(aggregated).toContainText("USER_OUTPUT_SUMMARIZE");
  const allBar = page.getByTestId("console-artifacts-bar");
  await expect(allBar).toBeVisible();
  await expect(allBar).toContainText("data.csv");
  await expect(allBar).toContainText("summary.csv");
  await expect(allBar.getByTestId("artifact-producer-badge")).toHaveCount(2);
  await expect(allBar).toContainText("Build Report");
  await expect(allBar).toContainText("Summarize");

  // Clicking a node focuses its log, artifacts and back-to-all control.
  await page.locator(".react-flow__node").filter({ hasText: "Build Report" }).click();
  await expect(page.locator(".run-console__title")).toContainText("Build Report");
  await expect(page.locator(".run-console__log")).toContainText("USER_OUTPUT_BUILD_REPORT", {
    timeout: 20_000,
  });
  await expect
    .poll(() => artifactRequests.some((search) => new URLSearchParams(search).get("node_id") === "build_report"))
    .toBe(true);
  const scopedBar = page.getByTestId("console-artifacts-bar");
  await expect(scopedBar).toContainText("data.csv");
  await expect(scopedBar).not.toContainText("summary.csv");

  // Output only replaces raw technical log bytes with filtered line counts.
  await page.getByTestId("log-view-output").click();
  await expect(page.getByTestId("log-eof-note")).toContainText("filtered line");
  await expect(page.getByTestId("log-eof-note")).not.toContainText("bytes");
  await page.getByTestId("log-view-all").click();
  await expect(page.getByTestId("log-eof-note")).toContainText("bytes");

  await page.getByRole("tab", { name: "Artifacts" }).click();
  const artifactsPanel = page.getByTestId("run-artifacts").first();
  await expect(artifactsPanel.getByTestId("artifact-row")).toHaveCount(1);
  await expect(artifactsPanel).toContainText("data.csv");
  await expect(artifactsPanel).not.toContainText("summary.csv");
  await expect(artifactsPanel.getByTestId("artifact-producer")).toContainText("Build Report");

  await page.getByTestId("back-to-all-logs").click();
  await expect(page.locator(".run-console__title")).toContainText("All logs");
  await expect(aggregated).toBeVisible();
  await expect(aggregated).toContainText("USER_OUTPUT_SUMMARIZE");
  await expect
    .poll(() => artifactRequests.filter((search) => search === "").length)
    .toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("console-artifacts-bar")).toContainText("summary.csv");

  // History: the run link supports direct/new-tab routing, and row + View logs
  // both navigate to /runs/:id instead of switching to Tasks -> Run.
  await page.goto(`/tasks/${dagId}`);
  await page.getByRole("tab", { name: "History" }).click();
  const history = page.getByRole("region", { name: "Run history" });
  const runRow = history
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: String(runId), exact: true }) });
  await expect(runRow).toBeVisible();
  const runLink = runRow.getByRole("link", { name: String(runId), exact: true });
  await expect(runLink).toHaveAttribute("href", `/runs/${runId}`);

  const historyUrl = `/tasks/${dagId}?tab=history`;
  const [popup] = await Promise.all([
    page.context().waitForEvent("page"),
    runLink.click({ modifiers: ["ControlOrMeta"] }),
  ]);
  await expect(popup).toHaveURL(new RegExp(`/runs/${runId}`));
  await popup.close();

  await page.goto(historyUrl);
  const rowCell = page
    .getByRole("region", { name: "Run history" })
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: String(runId), exact: true }) })
    .getByRole("link", { name: String(runId), exact: true });
  await rowCell.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
  await expect(page.getByRole("region", { name: "Run log console" })).toBeVisible();

  await page.goto(historyUrl);
  await page.getByRole("button", { name: new RegExp(`^Actions for run ${runId}$`) }).click();
  await page.getByRole("menuitem", { name: "View logs" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${runId}$`));
  await expect(page.getByRole("region", { name: "Run log console" })).toBeVisible();
});

async function attachUser(
  page: Page,
  dagId: number,
  username: string,
  roleName: string,
  roleId?: number,
): Promise<{ userId: number; roleId: number }> {
  const created = await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "RunnerPass123!", is_global_admin: false },
    }),
  );
  let resolvedRoleId = roleId;
  if (resolvedRoleId === undefined) {
    const roles = (await json(await page.request.get("/api/roles"))) as Array<{
      id: number;
      name: string;
    }>;
    const role = roles.find((row) => row.name === roleName);
    expect(role, roleName).toBeTruthy();
    resolvedRoleId = role!.id;
  }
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
            role_id: resolvedRoleId,
            effect: "allow",
          },
        ],
      },
    }),
  );
  return { userId: created.id as number, roleId: resolvedRoleId };
}

async function watchForbidden(browser: Browser, username: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const forbidden: string[] = [];
  page.on("response", (response) => {
    if (response.status() === 403) {
      forbidden.push(`${response.request().method()} ${response.url()}`);
    }
  });
  await signIn(page, username, "RunnerPass123!");
  return { context, page, forbidden };
}

test("runner and view-only users stay log, XCom and artifact isolated on run detail", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const { dagId, runId, suffix } = await seedAttributedRun(page);
  const runnerUser = `e2e_attr_runner_${suffix}`;
  const strictUser = `e2e_attr_viewer_${suffix}`;
  const runner = await attachUser(page, dagId, runnerUser, "Runner");
  const strictRole = await json(
    await page.request.post("/api/roles", {
      data: { name: `E2E Run View Only ${suffix}`, permissions: ["task.view"] },
    }),
  );
  const strictRoleId = strictRole.id as number;
  const strict = await attachUser(page, dagId, strictUser, "", strictRoleId);

  try {
    // Runner: has download artifacts, but no task.view_logs / task.view_xcom.
    const runnerSession = await watchForbidden(browser, runnerUser);
    try {
      const runnerPage = runnerSession.page;
      await runnerPage.goto(`/runs/${runId}`);
      const runnerConsole = runnerPage.getByRole("region", { name: "Run log console" });
      await expect(runnerConsole).toBeVisible();
      // Runner lacks task.view_dag by default: no canvas, no node identities.
      await expect(runnerPage.locator(".run-detail-canvas")).toHaveCount(0);
      await expect(runnerPage.getByTestId("run-canvas-hint")).toHaveCount(0);
      await expect(runnerPage.getByRole("button", { name: "Retry from node" })).toHaveCount(0);
      await expect(runnerConsole.getByTestId("log-view-all")).toHaveCount(0);
      await expect(runnerConsole.getByTestId("log-view-output")).toHaveCount(0);
      await expect(runnerConsole).not.toContainText("Build Report");
      await expect(runnerConsole).toContainText("USER_OUTPUT_BUILD_REPORT");
      await expect(runnerConsole).toContainText("USER_OUTPUT_SUMMARIZE");
      await expect(runnerPage.locator("body")).not.toContainText("TECH_STDERR_ONLY");
      await expect(runnerPage.locator("body")).not.toContainText("Build Report");
      await expect(runnerPage.getByRole("tab", { name: "XCom Output" })).toHaveCount(0);
      await expect(runnerPage.getByRole("tab", { name: "Artifacts" })).toBeVisible();
      const runnerArtifactsBar = runnerPage.getByTestId("console-artifacts-bar");
      await expect(runnerArtifactsBar).toContainText("data.csv");
      await expect(runnerArtifactsBar).toContainText("summary.csv");
      await expect(runnerArtifactsBar).not.toContainText("Build Report");
      await runnerPage.getByRole("tab", { name: "Artifacts" }).click();
      await expect(runnerPage.getByTestId("run-artifacts").first()).toContainText("data.csv");
      await expect(runnerPage.getByTestId("run-artifacts").first()).toContainText("summary.csv");
      await expect(runnerPage.getByTestId("run-artifacts").first()).not.toContainText("Build Report");
      expect(runnerSession.forbidden).toEqual([]);

      // Direct API bypass probes remain isolated server-side.
      const runnerXcom = await runnerPage.request.get(`/api/runs/${runId}/xcom`);
      expect(runnerXcom.status()).toBe(403);
      const runnerLogs = await json(
        await runnerPage.request.get(`/api/runs/${runId}/logs?view=all`),
      );
      expect(JSON.stringify(runnerLogs)).not.toContain("TECH_STDERR_ONLY");
      expect(JSON.stringify(runnerLogs)).not.toContain("Build Report");
      expect(JSON.stringify(runnerLogs)).not.toContain("build_report");
      const runnerArtifacts = await json(
        await runnerPage.request.get(`/api/runs/${runId}/artifacts`),
      );
      expect(runnerArtifacts.artifacts).toHaveLength(2);
      expect(
        runnerArtifacts.artifacts.every(
          (row: { producer_node_id: string | null; producer_node_name: string | null }) =>
            row.producer_node_id === null && row.producer_node_name === null,
        ),
      ).toBe(true);
    } finally {
      await runnerSession.context.close();
    }

    // View-only custom role: no logs toggle, no XCom, no artifacts, zero 403s.
    const strictSession = await watchForbidden(browser, strictUser);
    try {
      const strictPage = strictSession.page;
      await strictPage.goto(`/runs/${runId}`);
      await expect(strictPage.getByRole("region", { name: "Run log console" })).toBeVisible();
      await expect(strictPage.locator(".run-detail-canvas")).toHaveCount(0);
      await expect(strictPage.getByTestId("run-canvas-hint")).toHaveCount(0);
      await expect(strictPage.locator("body")).not.toContainText("Build Report");
      await expect(strictPage.getByTestId("log-view-all")).toHaveCount(0);
      await expect(strictPage.getByRole("tab", { name: "XCom Output" })).toHaveCount(0);
      await expect(strictPage.getByRole("tab", { name: "Artifacts" })).toHaveCount(0);
      await expect(strictPage.getByTestId("console-artifacts-bar")).toHaveCount(0);
      await strictPage.waitForTimeout(600);
      expect(strictSession.forbidden).toEqual([]);
      const denied = await strictPage.request.get(`/api/runs/${runId}/artifacts`);
      expect(denied.status()).toBe(403);
    } finally {
      await strictSession.context.close();
    }
  } finally {
    await page.request.put(`/api/dags/${dagId}/acls`, { data: { entries: [] } }).catch(() => undefined);
    await page.request.delete(`/api/local-users/${runner.userId}`).catch(() => undefined);
    await page.request.delete(`/api/local-users/${strict.userId}`).catch(() => undefined);
    await page.request.delete(`/api/roles/${strictRoleId}`).catch(() => undefined);
  }
});

test("node-focused artifacts query node_id and ignore a stale response", async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const { dagId, runId } = await seedAttributedRun(page);
  const artifactsPattern = `**/api/runs/${runId}/artifacts**`;
  try {
    let releaseBuild!: () => void;
    const buildGate = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let buildRequested!: () => void;
    const buildRequestedPromise = new Promise<void>((resolve) => {
      buildRequested = resolve;
    });
    let buildHandled!: () => void;
    const buildHandledPromise = new Promise<void>((resolve) => {
      buildHandled = resolve;
    });
    const requestedNodeIds: string[] = [];
    await page.route(artifactsPattern, async (route) => {
      const url = new URL(route.request().url());
      const nodeId = url.searchParams.get("node_id");
      requestedNodeIds.push(nodeId ?? "");
      if (nodeId === "build_report") {
        buildRequested();
        await buildGate;
        try {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              artifacts: [
                {
                  path: "data.csv",
                  name: "data.csv",
                  size_bytes: 12,
                  content_type: "text/csv",
                  modified_at: "2026-12-20T10:00:00Z",
                  producer_node_id: "build_report",
                  producer_node_name: "Build Report",
                },
              ],
              truncated: false,
            }),
          });
        } catch {
          // The component aborted the superseded request.
        } finally {
          buildHandled();
        }
        return;
      }
      try {
        await route.continue();
      } catch {
        // The component aborted a superseded request.
      }
    });

    await page.goto(`/runs/${runId}`);
    await expect(page.getByRole("heading", { name: `Run ${runId}` })).toBeVisible();
    await page.getByRole("tab", { name: "Artifacts" }).click();
    const panel = page.getByTestId("run-artifacts").first();
    await expect(panel).toContainText("data.csv");
    await expect(panel).toContainText("summary.csv");
    expect(requestedNodeIds).toContain("");

    await page.locator(".react-flow__node").filter({ hasText: "Build Report" }).click();
    await buildRequestedPromise;
    // Switch nodes while the first node's artifact response is still in flight.
    await page.locator(".react-flow__node").filter({ hasText: "Summarize" }).click();
    await page.getByRole("tab", { name: "Artifacts" }).click();
    await expect(panel).toContainText("summary.csv");
    await expect(panel).not.toContainText("data.csv");
    expect(requestedNodeIds).toContain("build_report");
    expect(requestedNodeIds).toContain("summarize");

    releaseBuild();
    await buildHandledPromise;
    await expect(panel).toContainText("summary.csv");
    await expect(panel).not.toContainText("data.csv");

    await page.getByTestId("back-to-all-logs").click();
    await page.getByRole("tab", { name: "Artifacts" }).click();
    await expect(panel).toContainText("data.csv");
    await expect(panel).toContainText("summary.csv");
    expect(requestedNodeIds.filter((value) => value === "").length).toBeGreaterThanOrEqual(2);
  } finally {
    await page.unroute(artifactsPattern).catch(() => undefined);
    await page.request.delete(`/api/dags/${dagId}`).catch(() => undefined);
  }
});
