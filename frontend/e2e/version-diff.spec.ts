import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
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

const GREETING_INPUT = {
  name: "greeting",
  type: "string",
  required: true,
  sensitive: false,
};

function v1Definition() {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [GREETING_INPUT],
        position: { x: 40, y: 120 },
      },
      {
        id: "write",
        display_name: "Write rows",
        operator: "bash",
        pass_output_to_downstream: false,
        config: { command: "echo v1\necho keep\necho old line" },
        position: { x: 340, y: 120 },
      },
      {
        id: "legacy",
        display_name: "Legacy wait",
        operator: "timedelta",
        pass_output_to_downstream: false,
        config: { seconds: 5 },
        position: { x: 340, y: 280 },
      },
    ],
    edges: [
      { source: "start", target: "write" },
      { source: "start", target: "legacy" },
    ],
    variables: [{ name: "env", value: "dev" }],
  };
}

function v2Definition() {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [{ ...GREETING_INPUT, required: false }],
        position: { x: 40, y: 120 },
      },
      {
        id: "write",
        display_name: "Write rows",
        operator: "bash",
        pass_output_to_downstream: false,
        config: { command: "echo v1\necho keep\necho new line\necho extra" },
        position: { x: 340, y: 120 },
      },
      {
        id: "notify",
        display_name: "Notify",
        operator: "bash",
        pass_output_to_downstream: false,
        config: { command: "echo notify" },
        position: { x: 620, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "write" },
      { source: "write", target: "notify" },
    ],
    variables: [{ name: "env", value: "prod" }],
  };
}

function draftDefinition() {
  const base = v2Definition();
  return {
    ...base,
    nodes: base.nodes.map((node) =>
      node.id === "write"
        ? {
            ...node,
            config: {
              command: "echo v1\necho keep\necho new line\necho extra\necho draft only",
            },
          }
        : node,
    ),
  };
}

async function seedTask(page: Page, suffix: string) {
  const name = `E2E version diff ${suffix}`;
  const created = await json(
    await page.request.post("/api/dags", { data: { name, concurrency: 4 } }),
  );
  const dagId = created.id as number;
  const v1 = await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition: v1Definition() },
    }),
  );
  const v2 = await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition: v2Definition(), set_active: true },
    }),
  );
  expect(v1.is_active).toBe(true);
  expect(v2.is_active).toBe(true);
  const saved = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: draftDefinition() },
  });
  await json(saved);
  return { dagId, name, v1Id: v1.id as number, v2Id: v2.id as number };
}

async function roleId(page: Page, name: string) {
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const row = roles.find((item) => item.name === name);
  expect(row, `role ${name}`).toBeTruthy();
  return row!.id;
}

async function createViewer(page: Page, username: string) {
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: "secret123", is_global_admin: false },
    }),
  );
}

async function grantViewer(page: Page, dagId: number, username: string) {
  const saved = await page.request.put(`/api/dags/${dagId}/acls`, {
    data: {
      entries: [
        {
          subject_type: "user",
          subject_id: username,
          role_id: await roleId(page, "Viewer"),
          effect: "allow",
        },
      ],
    },
  });
  await json(saved);
}

test("compares v1 with v2, toggles changed-only, and shows No differences for identical snapshots", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const task = await seedTask(page, `published-${Date.now()}`);

  await page.goto(`/tasks/${task.dagId}?tab=history`);
  await expect(page.getByRole("heading", { name: "History", exact: true })).toBeVisible();
  await expect(page.getByTestId("compare-versions-button")).toBeVisible();
  await expect(page.getByTestId("compare-with-active-button")).toBeVisible();

  await page.getByTestId("compare-versions-button").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Compare versions" })).toBeVisible();
  await expect(dialog.getByLabel("Base version")).toHaveValue(`version:${task.v1Id}`);
  await expect(dialog.getByLabel("Target version")).toHaveValue(`version:${task.v2Id}`);

  const summary = dialog.getByTestId("version-diff-summary");
  await expect(summary).toContainText("+1 added");
  await expect(summary).toContainText("-1 removed");
  await expect(summary).toContainText("~1 modified nodes");
  await expect(summary).toContainText("±2 edges");
  await expect(dialog.getByTestId("version-diff-task-summary")).toContainText("2 task settings");

  // Unchanged Start is hidden while "Changed only" is on.
  await expect(dialog.getByTestId("diff-node-start")).toHaveCount(0);

  const write = dialog.getByTestId("diff-node-write");
  await expect(write).toHaveAttribute("data-status", "modified");
  await expect(write.locator('[data-field-path="config.command"]')).toBeVisible();
  await expect(write.locator('[data-line-type="add"]').filter({ hasText: "new line" })).toBeVisible();
  await expect(write.locator('[data-line-type="remove"]').filter({ hasText: "old line" })).toBeVisible();
  await expect(write.locator('[data-line-type="same"]').filter({ hasText: "echo keep" })).toBeVisible();

  const notify = dialog.getByTestId("diff-node-notify");
  await expect(notify).toHaveAttribute("data-status", "added");
  await expect(notify).toContainText("echo notify");
  const legacy = dialog.getByTestId("diff-node-legacy");
  await expect(legacy).toHaveAttribute("data-status", "removed");
  await expect(legacy).toContainText('"seconds": 5');

  const edges = dialog.getByTestId("version-diff-edges");
  await expect(edges.getByTestId("diff-edge-0")).toContainText("start → legacy");
  await expect(edges.getByTestId("diff-edge-0")).toHaveAttribute("data-status", "removed");
  await expect(edges.getByTestId("diff-edge-1")).toContainText("write → notify");
  await expect(edges.getByTestId("diff-edge-1")).toHaveAttribute("data-status", "added");

  const taskChanges = dialog.getByTestId("version-diff-task-changes");
  await expect(taskChanges.getByTestId("diff-variable-env")).toContainText("dev");
  await expect(taskChanges.getByTestId("diff-variable-env")).toContainText("prod");
  await expect(taskChanges.getByTestId("diff-input-greeting")).toContainText("required");

  // Node diffs collapse and expand.
  await write.locator("button").first().click();
  await expect(write.locator('[data-line-type="add"]')).toHaveCount(0);
  await expect(write.locator("button").first()).toHaveAttribute("aria-expanded", "false");
  await write.locator("button").first().click();
  await expect(write.locator('[data-line-type="add"]').filter({ hasText: "new line" })).toBeVisible();

  // "Changed only" off shows the unchanged node and unchanged edge.
  await dialog.getByLabel("Changed only").uncheck();
  await expect(dialog.getByTestId("diff-node-start")).toHaveAttribute("data-status", "unchanged");
  await expect(edges).toContainText("start → write");
  await dialog.getByLabel("Changed only").check();
  await expect(dialog.getByTestId("diff-node-start")).toHaveCount(0);

  // v1 vs v1 shows the clean No differences state.
  await dialog.getByLabel("Base version").selectOption({ label: "v1" });
  await dialog.getByLabel("Target version").selectOption({ label: "v1" });
  const empty = dialog.getByTestId("version-diff-empty");
  await expect(empty).toBeVisible();
  await expect(empty).toContainText("No differences");
  await expect(summary).toContainText("+0 added");
  await expect(summary).toContainText("±0 edges");

  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Draft vs Active quick action opens the active snapshot against Current Draft.
  await page.getByTestId("compare-with-active-button").click();
  const draftDialog = page.getByRole("dialog");
  await expect(draftDialog).toBeVisible();
  await expect(draftDialog.getByLabel("Base version")).toHaveValue(`version:${task.v2Id}`);
  await expect(draftDialog.getByLabel("Base version").locator("option:checked")).toHaveText(
    "v2 (Active)",
  );
  await expect(draftDialog.getByLabel("Target version")).toHaveValue("draft");
  await expect(draftDialog.getByLabel("Target version").locator("option:checked")).toHaveText(
    "Current Draft",
  );
  await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("+0 added");
  await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("~1 modified nodes");
  await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("±0 edges");
  const draftWrite = draftDialog.getByTestId("diff-node-write");
  await expect(
    draftWrite.locator('[data-line-type="add"]').filter({ hasText: "echo draft only" }),
  ).toBeVisible();
  await expect(draftDialog.getByTestId("version-diff-edges")).toHaveCount(0);

  // Switching Base to v1 compares v1 against Current Draft.
  await draftDialog.getByLabel("Base version").selectOption({ label: "v1" });
  await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("+1 added");
  await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("-1 removed");
  await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("±2 edges");
  await expect(
    draftDialog
      .getByTestId("diff-node-write")
      .locator('[data-line-type="add"]')
      .filter({ hasText: "echo draft only" }),
  ).toBeVisible();
});

test("version diff redacts camelCase secrets, string env values, and sensitive input defaults", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-secrets`;
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E secret diff ${suffix}`, concurrency: 2 },
    }),
  );
  const dagId = created.id as number;
  const secretDefinition = (level: "old" | "new") => ({
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: [
          { name: "greeting", type: "string", required: true, sensitive: false },
          {
            name: "token",
            type: "string",
            required: false,
            sensitive: true,
            default: `${level}-default-secret-value`,
          },
        ],
        position: { x: 40, y: 120 },
      },
      {
        id: "call",
        display_name: "Call API",
        operator: "bash",
        pass_output_to_downstream: false,
        config: {
          command: `echo ${level}`,
          accessToken: `${level}-access-token-value`,
          clientSecret: `${level}-client-secret-value`,
          apiKey: `${level}-api-key-value`,
          privateKey: `${level}-private-key-value`,
          env: `API_KEY=${level}-env-secret-value\nLOG_LEVEL=${level === "old" ? "info" : "debug"}`,
        },
        position: { x: 320, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "call" }],
    variables: [],
  });
  const publishableDefinition = (level: "old" | "new") => {
    const definition = secretDefinition(level);
    definition.nodes[0].inputs = [
      { name: "greeting", type: "string", required: true, sensitive: false },
    ];
    return definition;
  };
  const v1 = await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition: publishableDefinition("old") },
    }),
  );
  const v2 = await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition: publishableDefinition("new"), set_active: true },
    }),
  );
  const v1Id = v1.id as number;
  const v2Id = v2.id as number;

  const detailFor = (id: number, version: number, level: "old" | "new", active: boolean) => ({
    id,
    version,
    is_active: active,
    archived: false,
    created_at: "2026-12-20T08:00:00Z",
    created_by: null,
    definition: secretDefinition(level),
  });
  await page.route(`**/api/dags/${dagId}/versions/${v1Id}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(detailFor(v1Id, 1, "old", false)),
    }),
  );
  await page.route(`**/api/dags/${dagId}/versions/${v2Id}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(detailFor(v2Id, 2, "new", true)),
    }),
  );

  await page.goto(`/tasks/${dagId}?tab=history`);
  await expect(page.getByRole("heading", { name: "History", exact: true })).toBeVisible();
  await page.getByTestId("compare-versions-button").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("version-diff-summary")).toContainText("~1 modified nodes");
  await expect(dialog.getByTestId("version-diff-task-summary")).toContainText("1 task setting");

  const tokenRow = dialog.getByTestId("diff-input-token");
  await expect(tokenRow).toBeVisible();
  await expect(tokenRow).toHaveAttribute("data-status", "modified");
  await expect(tokenRow).toContainText("default");
  await expect(tokenRow).toContainText("[redacted] (changed)");
  await expect(tokenRow).not.toContainText("old-default-secret-value");
  await expect(tokenRow).not.toContainText("new-default-secret-value");

  const callNode = dialog.getByTestId("diff-node-call");
  await expect(callNode).toHaveAttribute("data-status", "modified");
  const envField = callNode.locator('[data-field-path="config.env"]');
  await expect(envField).toContainText("API_KEY=[redacted]");
  await expect(envField).toContainText("LOG_LEVEL=debug");
  await expect(callNode.locator('[data-field-path="config.accessToken"]')).toContainText(
    "[redacted] (changed)",
  );
  await expect(callNode.locator('[data-field-path="config.clientSecret"]')).toContainText(
    "[redacted] (changed)",
  );
  await expect(callNode.locator('[data-field-path="config.apiKey"]')).toContainText(
    "[redacted] (changed)",
  );
  await expect(callNode.locator('[data-field-path="config.privateKey"]')).toContainText(
    "[redacted] (changed)",
  );

  const dialogText = await dialog.innerText();
  for (const secret of [
    "old-default-secret-value",
    "new-default-secret-value",
    "old-access-token-value",
    "new-access-token-value",
    "old-client-secret-value",
    "new-client-secret-value",
    "old-api-key-value",
    "new-api-key-value",
    "old-private-key-value",
    "new-private-key-value",
    "old-env-secret-value",
    "new-env-secret-value",
  ]) {
    expect(dialogText, `leaked ${secret}`).not.toContain(secret);
  }
});

test("a viewer without task.view_dag cannot open version diff, while task.view_dag unlocks it", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-viewer`;
  const task = await seedTask(page, suffix);
  const viewer = `e2e-diff-viewer-${suffix}`;
  await createViewer(page, viewer);
  await grantViewer(page, task.dagId, viewer);

  const viewerContext = await browser.newContext();
  const viewerPage = await viewerContext.newPage();
  try {
    await signIn(viewerPage, viewer, "secret123");
    await viewerPage.goto(`/tasks/${task.dagId}?tab=history`);
    await expect(viewerPage.getByRole("heading", { name: "History", exact: true })).toBeVisible();
    // Default Viewer has no task.view_dag: the definition is stripped server-side.
    await expect(viewerPage.getByTestId("compare-versions-button")).toHaveCount(0);
    await expect(viewerPage.getByTestId("compare-with-active-button")).toHaveCount(0);
    const deniedDetail = await viewerPage.request.get(
      `/api/dags/${task.dagId}/versions/${task.v1Id}`,
    );
    expect(deniedDetail.status()).toBe(200);
    expect((await deniedDetail.json()).definition).toBeUndefined();

    // Granting task.view_dag through a second role restores version diff.
    const dagRole = await json(
      await page.request.post("/api/roles", {
        data: {
          name: `E2E Diff Dag Reader ${suffix}`,
          permissions: ["task.view", "task.view_dag"],
        },
      }),
    );
    const currentAcl = await json(
      await page.request.get(`/api/dags/${task.dagId}/acls`),
    );
    const entries = (currentAcl.entries as Array<Record<string, unknown>>).map(
      (entry) => ({
        subject_type: entry.subject_type,
        subject_id: entry.subject_id,
        role_id: entry.role_id,
        effect: entry.effect,
      }),
    );
    entries.push({
      subject_type: "user",
      subject_id: viewer,
      role_id: dagRole.id,
      effect: "allow",
    });
    const savedAcl = await page.request.put(`/api/dags/${task.dagId}/acls`, {
      data: { entries },
    });
    expect(savedAcl.ok(), await savedAcl.text()).toBeTruthy();

    await viewerPage.reload();
    await expect(viewerPage.getByRole("heading", { name: "History", exact: true })).toBeVisible();
    await expect(viewerPage.getByTestId("compare-with-active-button")).toBeVisible();

    await viewerPage.getByTestId("compare-versions-button").click();
    const dialog = viewerPage.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Base version")).toHaveValue(`version:${task.v1Id}`);
    await expect(dialog.getByLabel("Target version")).toHaveValue(`version:${task.v2Id}`);
    await expect(dialog.getByTestId("version-diff-summary")).toContainText("+1 added");
    await expect(
      dialog
        .getByTestId("diff-node-write")
        .locator('[data-line-type="add"]')
        .filter({ hasText: "new line" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(viewerPage.getByRole("dialog")).toHaveCount(0);

    await viewerPage.getByTestId("compare-with-active-button").click();
    const draftDialog = viewerPage.getByRole("dialog");
    await expect(draftDialog).toBeVisible();
    await expect(draftDialog.getByLabel("Base version")).toHaveValue(`version:${task.v2Id}`);
    await expect(draftDialog.getByLabel("Target version")).toHaveValue("draft");
    await expect(draftDialog.getByTestId("version-diff-summary")).toContainText("~1 modified nodes");
    await expect(
      draftDialog
        .getByTestId("diff-node-write")
        .locator('[data-line-type="add"]')
        .filter({ hasText: "echo draft only" }),
    ).toBeVisible();
  } finally {
    await viewerContext.close();
  }
});
