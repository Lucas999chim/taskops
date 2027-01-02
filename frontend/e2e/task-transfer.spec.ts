import { expect, test, type APIResponse, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";

import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const DATA_SOURCE_PASSWORD = "super-secret-e2e-password";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function json(response: APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

function transferDefinition(dataSourceId: number) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        position: { x: 40, y: 120 },
      },
      {
        id: "db",
        display_name: "Query",
        operator: "sql_execute",
        config: { data_source: String(dataSourceId), sql: "SELECT 1" },
        position: { x: 320, y: 120 },
      },
      {
        id: "say",
        display_name: "Say",
        operator: "bash",
        config: { command: "echo transfer" },
        position: { x: 600, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "db" }],
  };
}

test("export JSON, import with re-bound connection, missing-connection preview, and clone", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);

  const suffix = `${Date.now()}`;
  const folder = await json(
    await page.request.post("/api/folders", {
      data: { name: `E2E Transfer Folder ${suffix}` },
    }),
  );
  const connectionName = `E2E Transfer DB ${suffix}`;
  const dataSource = await json(
    await page.request.post("/api/data-sources", {
      data: {
        name: connectionName,
        jdbc_url: "jdbc:postgresql://db.internal:5432/app",
        username: "db-user",
        password: DATA_SOURCE_PASSWORD,
      },
    }),
  );
  const sourceName = `E2E Transfer Source ${suffix}`;
  const created = await json(
    await page.request.post("/api/dags", {
      data: {
        name: sourceName,
        description: "Transfer E2E source",
        concurrency: 3,
        folder_id: folder.id,
      },
    }),
  );
  const sourceId = created.id as number;
  await json(
    await page.request.post(`/api/dags/${sourceId}/versions`, {
      data: { definition: transferDefinition(dataSource.id as number) },
    }),
  );
  const schedule = await page.request.put(`/api/dags/${sourceId}/schedule`, {
    data: {
      enabled: true,
      cron: "0 0 1 1 *",
      timezone: "UTC",
      catch_up: false,
    },
  });
  expect(schedule.ok(), await schedule.text()).toBeTruthy();

  // Export JSON from the task actions menu downloads <slug>.taskops.json.
  await page.goto(`/tasks/${sourceId}`);
  await expect(page.getByRole("heading", { name: sourceName })).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Export JSON" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(`e2e-transfer-source-${suffix}.taskops.json`);
  const downloadPath = await download.path();
  expect(downloadPath).toBeTruthy();
  const exportText = readFileSync(downloadPath, "utf8");
  const exported = JSON.parse(exportText) as {
    schema_version: number;
    task: { name: string; concurrency: number; schedule_enabled: boolean };
    definition: { nodes: Array<{ id: string }> };
    connection_refs: Record<string, { kind: string; name: string }>;
  };
  expect(exported.schema_version).toBe(1);
  expect(exported.task.name).toBe(sourceName);
  expect(exported.task.concurrency).toBe(3);
  expect(exported.task.schedule_enabled).toBe(true);
  expect(exported.definition.nodes).toHaveLength(3);
  expect(Object.values(exported.connection_refs)).toContainEqual({
    kind: "data_source",
    name: connectionName,
  });
  expect(exportText).not.toContain(DATA_SOURCE_PASSWORD);
  expect(exportText).not.toContain("password_ciphertext");
  const exportedPath = testInfo.outputPath("exported.taskops.json");
  writeFileSync(exportedPath, exportText, "utf8");

  // Simulate a different environment: remove the source task + connection and
  // recreate the connection with the same name and a new id.
  const removedTask = await page.request.delete(`/api/dags/${sourceId}`);
  expect(removedTask.status()).toBe(204);
  const removedConnection = await page.request.delete(
    `/api/data-sources/${dataSource.id as number}`,
  );
  expect(removedConnection.status()).toBe(204);
  const recreated = await json(
    await page.request.post("/api/data-sources", {
      data: {
        name: connectionName,
        jdbc_url: "jdbc:postgresql://db-new.internal:5432/app",
        username: "db-user",
        password: DATA_SOURCE_PASSWORD,
      },
    }),
  );
  const newConnectionId = recreated.id as number;
  expect(newConnectionId).not.toBe(dataSource.id as number);

  // Import JSON from the Explorer "+ New" menu: upload file, choose folder,
  // preview (nodes count + matched connections), then confirm and open Design.
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await page.getByTestId("explorer-new-menu-trigger").click();
  await page.getByRole("menuitem", { name: /Import JSON/ }).click();
  const importDialog = page.getByRole("dialog");
  await expect(importDialog.getByRole("heading", { name: "Import task JSON" })).toBeVisible();
  await page.locator("#import-task-file").setInputFiles(exportedPath);
  await expect(page.locator("#import-task-name")).toHaveValue(sourceName);
  await chooseSelect(page.locator("#import-task-folder"), `E2E Transfer Folder ${suffix}`);
  await importDialog.getByRole("button", { name: "Preview" }).click();
  const preview = importDialog.getByTestId("import-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toBeInViewport({ ratio: 1 });
  await expect(preview.getByTestId("import-preview-nodes")).toContainText("3 nodes");
  await expect(preview).toContainText("All referenced connections matched");
  await expect(importDialog.getByTestId("import-missing-connections")).toHaveCount(0);
  await importDialog.getByRole("button", { name: "Import task" }).click();
  await page.waitForURL(/\/tasks\/\d+\?tab=design$/);
  const importedId = Number.parseInt(
    /\/tasks\/(\d+)/.exec(new URL(page.url()).pathname)?.[1] ?? "",
    10,
  );
  expect(importedId).toBeGreaterThan(0);
  await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "Save draft" })).toBeVisible({
    timeout: 15_000,
  });

  const importedDetail = (await json(await page.request.get(`/api/dags/${importedId}`))) as {
    name: string;
    published: boolean;
    schedule_enabled: boolean;
    folder_id: number | null;
    concurrency: number;
  };
  expect(importedDetail.name).toBe(sourceName);
  expect(importedDetail.published).toBe(false);
  expect(importedDetail.schedule_enabled).toBe(false);
  expect(importedDetail.folder_id).toBe(folder.id);
  expect(importedDetail.concurrency).toBe(3);
  const importedDraft = (await json(
    await page.request.get(`/api/dags/${importedId}/draft`),
  )) as { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } };
  const importedDbNode = importedDraft.definition.nodes.find((node) => node.id === "db");
  expect(importedDbNode?.config.data_source).toBe(String(newConnectionId));
  const importedSchedule = (await json(
    await page.request.get(`/api/dags/${importedId}/schedule`),
  )) as { enabled: boolean };
  expect(importedSchedule.enabled).toBe(false);
  const importedVersions = (await json(
    await page.request.get(`/api/dags/${importedId}/versions`),
  )) as unknown[];
  expect(importedVersions).toHaveLength(0);

  // Missing connection preview: clearly surfaced, then imported as a Draft
  // with the reference cleared.
  const missingName = `Missing Transfer DB ${suffix}`;
  const missingDocument = structuredClone(exported);
  for (const entry of Object.values(missingDocument.connection_refs)) {
    if (entry.kind === "data_source") entry.name = missingName;
  }
  await page.goto("/tasks");
  await page.getByTestId("explorer-new-menu-trigger").click();
  await page.getByRole("menuitem", { name: /Import JSON/ }).click();
  const missingDialog = page.getByRole("dialog");
  await page.locator("#import-task-json").fill(JSON.stringify(missingDocument));
  await expect(page.locator("#import-task-name")).toHaveValue(sourceName);
  await page.locator("#import-task-name").fill(`E2E Missing Import ${suffix}`);
  await missingDialog.getByRole("button", { name: "Preview" }).click();
  const missingWarning = missingDialog.getByTestId("import-missing-connections");
  await expect(missingWarning).toBeVisible();
  await expect(missingWarning).toBeInViewport({ ratio: 1 });
  await expect(missingWarning).toContainText("Missing connections (1)");
  await expect(missingWarning).toContainText(missingName);
  await expect(missingWarning).toContainText("db.data_source");
  const warningPlacement = await missingDialog.evaluate((dialog) => {
    const warning = dialog.querySelector('[data-testid="import-missing-connections"]');
    if (!warning) return null;
    const rect = warning.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      inScrollableBody: Boolean(warning.closest('[data-slot="dialog-body"]')),
      dialogTop: dialogRect.top,
      dialogBottom: dialogRect.bottom,
      dialogLeft: dialogRect.left,
      dialogRight: dialogRect.right,
    };
  });
  expect(warningPlacement).not.toBeNull();
  expect(warningPlacement!.inScrollableBody).toBe(false);
  expect(warningPlacement!.top).toBeGreaterThanOrEqual(0);
  expect(warningPlacement!.bottom).toBeLessThanOrEqual(720);
  expect(warningPlacement!.left).toBeGreaterThanOrEqual(0);
  expect(warningPlacement!.right).toBeLessThanOrEqual(1280);
  expect(warningPlacement!.top).toBeGreaterThanOrEqual(warningPlacement!.dialogTop - 1);
  expect(warningPlacement!.bottom).toBeLessThanOrEqual(warningPlacement!.dialogBottom + 1);
  expect(warningPlacement!.left).toBeGreaterThanOrEqual(warningPlacement!.dialogLeft - 1);
  expect(warningPlacement!.right).toBeLessThanOrEqual(warningPlacement!.dialogRight + 1);
  await missingDialog.getByRole("button", { name: "Import task" }).click();
  await page.waitForURL(/\/tasks\/\d+\?tab=design$/);
  const missingId = Number.parseInt(
    /\/tasks\/(\d+)/.exec(new URL(page.url()).pathname)?.[1] ?? "",
    10,
  );
  const missingDraft = (await json(
    await page.request.get(`/api/dags/${missingId}/draft`),
  )) as { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } };
  expect(
    missingDraft.definition.nodes.find((node) => node.id === "db")?.config.data_source,
  ).toBeNull();

  // Preflight warnings for legacy missing task_refs, missing variable, Python SDK
  // get_connection, missing plugin, and environment checks remain non-blocking.
  const preflightDocument = {
    schema_version: 1,
    task: { name: `E2E Preflight ${suffix}` },
    definition: {
      nodes: [
        {
          id: "trig",
          display_name: "Trigger",
          operator: "trigger_task",
          config: { target_dag_id: importedId },
          position: { x: 40, y: 120 },
        },
        {
          id: "sh",
          display_name: "Shell",
          operator: "bash",
          config: {
            command: "echo {{ var.E2E_MISSING_VAR }}",
            script_path: "/srv/e2e/job.sh",
          },
          position: { x: 240, y: 120 },
        },
        {
          id: "py",
          display_name: "Python",
          operator: "python",
          config: {
            mode: "inline",
            code: "import taskops\ntaskops.get_connection('E2E Missing SDK DB', kind='data_source')\n",
          },
          position: { x: 440, y: 120 },
        },
        {
          id: "ext",
          display_name: "Custom",
          operator: "e2e_missing_plugin",
          config: {},
          position: { x: 640, y: 120 },
        },
      ],
      edges: [],
    },
    connection_refs: {},
    failure_alerts: {
      alert_on_failure: true,
      email_enabled: true,
      email_to: ["ops@example.com"],
      email_cc: [],
      email_bcc: [],
      webhook_enabled: true,
      webhook_path: "/hooks/e2e",
    },
  };
  await page.goto("/tasks");
  await page.getByTestId("explorer-new-menu-trigger").click();
  await page.getByRole("menuitem", { name: /Import JSON/ }).click();
  const preflightDialog = page.getByRole("dialog");
  await page.locator("#import-task-json").fill(JSON.stringify(preflightDocument));
  await chooseSelect(page.locator("#import-task-folder"), `E2E Transfer Folder ${suffix}`);
  await preflightDialog.getByRole("button", { name: "Preview" }).click();
  await expect(preflightDialog.getByTestId("import-missing-connections")).toContainText(
    "Python SDK",
  );
  await expect(preflightDialog.getByTestId("import-missing-tasks")).toContainText(
    "Missing tasks (1)",
  );
  await expect(preflightDialog.getByTestId("import-missing-variables")).toContainText(
    "E2E_MISSING_VAR",
  );
  await expect(preflightDialog.getByTestId("import-missing-plugins")).toContainText(
    "e2e_missing_plugin",
  );
  await expect(preflightDialog.getByTestId("import-environment-notes")).toContainText(
    "/srv/e2e/job.sh",
  );
  await preflightDialog.getByRole("button", { name: "Import task" }).click();
  await page.waitForURL(/\/tasks\/\d+\?tab=design$/);
  const preflightId = Number.parseInt(
    /\/tasks\/(\d+)/.exec(new URL(page.url()).pathname)?.[1] ?? "",
    10,
  );
  const preflightDraft = (await json(
    await page.request.get(`/api/dags/${preflightId}/draft`),
  )) as { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } };
  expect(
    preflightDraft.definition.nodes.find((node) => node.id === "trig")?.config.target_dag_id,
  ).toBeNull();

  // Clone the re-bound imported task from its actions menu into an independent
  // Draft copy, then verify 409 duplicate-name handling stays in the dialog.
  await page.goto(`/tasks/${importedId}`);
  await expect(page.getByRole("heading", { name: sourceName })).toBeVisible();
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Clone", exact: true }).click();
  const cloneDialog = page.getByRole("dialog");
  await expect(cloneDialog.getByRole("heading", { name: "Clone task" })).toBeVisible();
  const cloneName = `E2E Clone Target ${suffix}`;
  await page.locator("#clone-task-name").fill(cloneName);
  await cloneDialog.getByRole("button", { name: "Clone task" }).click();
  await page.waitForURL(/\/tasks\/\d+\?tab=design$/);
  const clonedId = Number.parseInt(
    /\/tasks\/(\d+)/.exec(new URL(page.url()).pathname)?.[1] ?? "",
    10,
  );
  expect(clonedId).not.toBe(importedId);
  await expect(page.getByRole("button", { name: "Save draft" })).toBeVisible({
    timeout: 15_000,
  });
  const clonedDetail = (await json(await page.request.get(`/api/dags/${clonedId}`))) as {
    name: string;
    published: boolean;
    schedule_enabled: boolean;
  };
  expect(clonedDetail.name).toBe(cloneName);
  expect(clonedDetail.published).toBe(false);
  expect(clonedDetail.schedule_enabled).toBe(false);
  const clonedDraft = (await json(
    await page.request.get(`/api/dags/${clonedId}/draft`),
  )) as { definition: unknown };
  expect(clonedDraft.definition).toEqual(importedDraft.definition);
  const clonedVersions = (await json(
    await page.request.get(`/api/dags/${clonedId}/versions`),
  )) as unknown[];
  expect(clonedVersions).toHaveLength(0);

  // Duplicate name is refused with 409 and the dialog stays open with its message.
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Clone", exact: true }).click();
  const duplicateDialog = page.getByRole("dialog");
  await page.locator("#clone-task-name").fill(cloneName);
  await duplicateDialog.getByRole("button", { name: "Clone task" }).click();
  await expect(duplicateDialog.getByRole("alert")).toContainText(
    "A task with this name already exists",
  );
  await duplicateDialog.getByRole("button", { name: "Cancel" }).click();

  // Audit rows exist for both actions (UI labels are covered by AuditView tests).
  const importAudits = (await json(
    await page.request.get("/api/audits?action=task_imported"),
  )) as { items: Array<{ resource_id: string; actor: string }> };
  expect(importAudits.items.some((row) => row.resource_id === String(importedId))).toBe(true);
  const cloneAudits = (await json(
    await page.request.get("/api/audits?action=task_cloned"),
  )) as { items: Array<{ resource_id: string; detail: { source_dag_id?: number } }> };
  const cloneAudit = cloneAudits.items.find((row) => row.resource_id === String(clonedId));
  expect(cloneAudit?.detail.source_dag_id).toBe(importedId);

  // The intentional duplicate-name clone above logs one expected 409 in Chrome.
  const expectedConflict = errors.findIndex((text) => text.includes("409 (Conflict)"));
  expect(expectedConflict).toBeGreaterThanOrEqual(0);
  errors.splice(expectedConflict, 1);
  expect(errors).toEqual([]);
});
