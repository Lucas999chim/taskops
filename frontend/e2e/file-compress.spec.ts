import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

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

function startNode() {
  return {
    id: "start",
    display_name: "Start",
    operator: "start",
    config: {},
    pass_output_to_downstream: false,
    inputs: [],
    position: { x: 20, y: 120 },
  };
}

async function createPublishedTask(
  page: Page,
  name: string,
  definition: object,
): Promise<{ dagId: number; versionId: number }> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 1 },
  });
  expect(created.status(), await created.text()).toBe(201);
  const dagId = (await created.json()).id as number;
  const published = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: { definition },
  });
  expect(published.status(), await published.text()).toBe(201);
  return { dagId, versionId: (await published.json()).id as number };
}

async function runToCompletion(
  page: Page,
  dagId: number,
  expected = "success",
): Promise<{ runId: number; body: Record<string, unknown> }> {
  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status(), await triggered.text()).toBe(201);
  const runId = (await triggered.json()).id as number;
  let body: Record<string, unknown> = {};
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/runs/${runId}`);
        expect(response.status(), await response.text()).toBe(200);
        body = (await response.json()) as Record<string, unknown>;
        return body.status;
      },
      { timeout: 90_000 },
    )
    .toBe(expected);
  return { runId, body };
}

function attemptId(body: Record<string, unknown>, nodeId: string): number {
  const attempts = body.attempts as Array<{ id: number; node_id: string }>;
  const match = attempts.find((attempt) => attempt.node_id === nodeId);
  expect(match, nodeId).toBeTruthy();
  return match!.id;
}

async function xcomValues(
  page: Page,
  runId: number,
  attempt: number,
): Promise<Record<string, unknown>> {
  const response = await page.request.get(`/api/runs/${runId}/xcom`);
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as {
    attempts: Array<{ attempt_id: number; xcom: { status: string; values: Record<string, unknown> } }>;
  };
  const match = body.attempts.find((item) => item.attempt_id === attempt);
  expect(match?.xcom.status).toBe("ok");
  return match!.xcom.values;
}

test("File Compress palette, inspector, guide, SQL Export round-trip, and artifact download", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);

  const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const sourceTable = `e2e_fc_src_${stamp}`;
  const sourceName = `E2E file compress source ${stamp}`;
  const source = await page.request.post("/api/data-sources", {
    data: {
      name: sourceName,
      jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
      driver: "postgresql",
      username: "orchestrator",
      password: "change-me",
    },
  });
  expect([200, 201]).toContain(source.status());

  const setupSql = [
    `CREATE TABLE ${sourceTable}(id INTEGER, name TEXT)`,
    `INSERT INTO ${sourceTable}(id, name) VALUES (1, 'Ada'), (2, 'O''Brien')`,
  ].join("; ");
  const setup = await createPublishedTask(page, `E2E file compress setup ${stamp}`, {
    nodes: [
      startNode(),
      {
        id: "seed",
        display_name: "Seed table",
        operator: "sql_execute",
        config: { data_source: sourceName, sql: setupSql, allow_multi_statement: true },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 280, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "seed" }],
    variables: [],
  });
  await runToCompletion(page, setup.dagId);

  // sql_export -> file_compress (zip + gzip) -> extract, then download the
  // resulting archives and extracted files from /runs/:id Artifacts.
  const pipeline = await createPublishedTask(page, `E2E file compress pipeline ${stamp}`, {
    nodes: [
      startNode(),
      {
        id: "export",
        display_name: "Export CSV",
        operator: "sql_export",
        config: {
          data_source: sourceName,
          format: "csv",
          sql: `SELECT id, name FROM ${sourceTable} ORDER BY id`,
          filename: "orders_{{ ds_nodash }}",
          allow_download: false,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 240, y: 40 },
      },
      {
        id: "pack",
        display_name: "Pack ZIP",
        operator: "file_compress",
        config: {
          action: "compress",
          format: "zip",
          source_paths: "{{ xcom.export.output_path }}",
          output_path: "archives/orders.zip",
          overwrite: true,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 480, y: 20 },
      },
      {
        id: "unpack",
        display_name: "Unpack ZIP",
        operator: "file_compress",
        config: {
          action: "extract",
          format: "zip",
          source_paths: "{{ xcom.pack.output_path }}",
          output_path: "unpacked/",
          overwrite: true,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 720, y: 20 },
      },
      {
        id: "gz",
        display_name: "Pack GZIP",
        operator: "file_compress",
        config: {
          action: "compress",
          format: "gzip",
          source_paths: "{{ xcom.export.output_path }}",
          output_path: "archives/orders.csv.gz",
          overwrite: true,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 480, y: 200 },
      },
      {
        id: "gunzip",
        display_name: "Unpack GZIP",
        operator: "file_compress",
        config: {
          action: "extract",
          format: "gzip",
          source_paths: "{{ xcom.gz.output_path }}",
          output_path: "restored/orders.csv",
          overwrite: true,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 720, y: 200 },
      },
    ],
    edges: [
      { source: "start", target: "export" },
      { source: "export", target: "pack" },
      { source: "pack", target: "unpack" },
      { source: "export", target: "gz" },
      { source: "gz", target: "gunzip" },
    ],
    variables: [],
  });

  const { runId, body } = await runToCompletion(page, pipeline.dagId);
  expect(body.status).toBe("success");

  const exportValues = await xcomValues(page, runId, attemptId(body, "export"));
  const exportPath = String(exportValues.output_path);
  expect(exportPath).toMatch(/^orders_\d{8}\.csv$/);
  const packValues = await xcomValues(page, runId, attemptId(body, "pack"));
  expect(packValues.output_path).toBe("archives/orders.zip");
  expect(packValues.file_count).toBe(1);
  expect(Number(packValues.size_bytes)).toBeGreaterThan(0);
  expect(JSON.parse(String(packValues.files))).toEqual([exportPath]);
  const unpackValues = await xcomValues(page, runId, attemptId(body, "unpack"));
  expect(unpackValues.output_path).toBe("unpacked");
  expect(unpackValues.file_count).toBe(1);
  expect(JSON.parse(String(unpackValues.files))).toEqual([`unpacked/${exportPath}`]);
  expect(unpackValues.size_bytes).toBe(exportValues.byte_size);
  const gzValues = await xcomValues(page, runId, attemptId(body, "gz"));
  expect(gzValues.output_path).toBe("archives/orders.csv.gz");
  expect(gzValues.file_count).toBe(1);
  expect(JSON.parse(String(gzValues.files))).toEqual([exportPath]);
  const gunzipValues = await xcomValues(page, runId, attemptId(body, "gunzip"));
  expect(gunzipValues.output_path).toBe("restored/orders.csv");
  expect(gunzipValues.file_count).toBe(1);
  expect(JSON.parse(String(gunzipValues.files))).toEqual(["restored/orders.csv"]);

  // Artifacts panel lists the archives and extracted files, and browsers can
  // download them cleanly through the BFF.
  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("tab", { name: "Artifacts" })).toBeVisible();
  await page.getByRole("tab", { name: "Artifacts" }).click();
  const artifacts = page.getByTestId("run-artifacts");
  await expect(artifacts).toContainText("archives/orders.zip");
  await expect(artifacts).toContainText("archives/orders.csv.gz");
  await expect(artifacts).toContainText(`unpacked/${exportPath}`);
  await expect(artifacts).toContainText("restored/orders.csv");
  // Hidden CSV from allow_download=false must not appear in Artifacts list or be downloadable.
  const artifactsResp = await page.request.get(`/api/runs/${runId}/artifacts`);
  expect(artifactsResp.ok()).toBe(true);
  const artifactPaths = ((await artifactsResp.json()) as { artifacts: { path: string }[] }).artifacts.map(
    (item) => item.path,
  );
  expect(artifactPaths).not.toContain(exportPath);
  expect(artifactPaths).toContain("archives/orders.zip");
  const hiddenDownload = await page.request.get(`/api/runs/${runId}/artifacts/${exportPath}`);
  expect(hiddenDownload.status()).toBe(404);
  const manifestDownload = await page.request.get(
    `/api/runs/${runId}/artifacts/.taskops-artifact-policy.json`,
  );
  expect(manifestDownload.status()).toBe(404);

  const zipApi = await page.request.get(`/api/runs/${runId}/artifacts/archives/orders.zip`);
  expect(zipApi.status(), await zipApi.text()).toBe(200);
  expect(zipApi.headers()["content-type"]).toContain("application/zip");
  const zipBytes = await zipApi.body();
  expect(zipBytes.subarray(0, 4).toString("latin1")).toBe("PK\x03\x04");
  expect(zipBytes.includes(Buffer.from(exportPath))).toBe(true);

  const zipDownloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download archives/orders.zip" }).click();
  const zipDownload = await zipDownloadPromise;
  expect(zipDownload.suggestedFilename()).toBe("orders.zip");
  const zipDownloadPath = await zipDownload.path();
  expect(zipDownloadPath).toBeTruthy();
  expect(Buffer.compare(await readFile(zipDownloadPath!), zipBytes)).toBe(0);

  const gzApi = await page.request.get(`/api/runs/${runId}/artifacts/archives/orders.csv.gz`);
  expect(gzApi.status(), await gzApi.text()).toBe(200);
  expect(gzApi.headers()["content-type"]).toContain("application/gzip");
  const gzText = gunzipSync(await gzApi.body()).toString("utf8");
  expect(gzText).toContain("Ada");
  expect(gzText).toContain("O'Brien");

  const restored = await page.request.get(`/api/runs/${runId}/artifacts/restored/orders.csv`);
  expect(restored.status(), await restored.text()).toBe(200);
  expect(await restored.text()).toContain("O'Brien");

  // AC-4: Files palette category, icon colour, inspector fields, XCom hint,
  // and /operator-guide entry.
  await page.goto(`/tasks/${pipeline.dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(6);
  const palette = page.getByTestId("operator-palette");
  await palette.getByTestId("operator-palette-search").fill("file compress");
  const paletteItem = palette.getByTestId("operator-palette-item-file_compress");
  await expect(paletteItem).toBeVisible();
  await expect(paletteItem).toContainText("File Compress");
  await expect(palette.getByText("Files", { exact: true })).toBeVisible();
  await palette.getByTestId("operator-palette-search").fill("");
  await expect(paletteItem).toBeVisible();
  await expect(palette.getByTestId("operator-palette-item-file_import")).toBeVisible();
  const groupTitles = await palette.locator(".operator-palette__group-title").allTextContents();
  expect(groupTitles.indexOf("Files")).toBe(groupTitles.indexOf("Database") + 1);
  await expect(palette.getByText("Files", { exact: true })).toBeVisible();

  await page.getByTestId("operator-node-pack").click();
  const inspector = page.locator("#design-inspector");
  await expect(inspector).toContainText("File Compress");
  for (const field of ["action", "format", "source_paths", "output_path", "overwrite"]) {
    await expect(inspector.locator(`[data-field="${field}"]`), field).toBeVisible();
  }
  const accent = await inspector
    .getByTestId("inspector-header-stripe")
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(accent).toBe("rgb(146, 64, 14)");

  await inspector.getByRole("tab", { name: "Advanced" }).click();
  const hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("output_path");
  await expect(hint).toContainText("file_count");
  await expect(hint).toContainText("size_bytes");
  await expect(hint).toContainText("files");

  await page.goto("/operator-guide?operator=file_compress");
  const guide = page.getByTestId("guide-operator-detail");
  await expect(guide.getByRole("heading", { name: "File Compress", level: 2 })).toBeVisible();
  await expect(guide).toContainText("source_paths");
  await guide.getByTestId("guide-notes-limits").locator("summary").click();
  await expect(guide).toContainText("Zip Slip");
  await expect(guide).toContainText("500 MiB");
  await expect(guide).not.toContainText("OPERATOR_MAX_ARCHIVE_BYTES");
  await expect(guide).toContainText("output_path");
  await expect(guide).toContainText("file_count");
});
