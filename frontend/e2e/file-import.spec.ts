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

test("File Import palette, inspector, guide, and SQL Export round-trip (CSV + XLSX)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);

  const stamp = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const sourceTable = `e2e_fi_src_${stamp}`;
  const csvTarget = `e2e_fi_csv_${stamp}`;
  const xlsxTarget = `e2e_fi_xlsx_${stamp}`;
  const sourceName = `E2E file import source ${stamp}`;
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

  // Seed a source table and two targets in the same PostgreSQL database the
  // saved data source points at.
  const setupSql = [
    `CREATE TABLE ${sourceTable}(id INTEGER, name TEXT)`,
    `INSERT INTO ${sourceTable}(id, name) VALUES (1, 'Ada'), (2, 'O''Brien')`,
    `CREATE TABLE ${csvTarget}(id INTEGER, name TEXT)`,
    `INSERT INTO ${csvTarget}(id, name) VALUES (99, 'seed')`,
    `CREATE TABLE ${xlsxTarget}(id INTEGER, name TEXT)`,
    `INSERT INTO ${xlsxTarget}(id, name) VALUES (99, 'stale')`,
  ].join("; ");
  const setup = await createPublishedTask(page, `E2E file import setup ${stamp}`, {
    nodes: [
      startNode(),
      {
        id: "seed",
        display_name: "Seed tables",
        operator: "sql_execute",
        config: {
          data_source: sourceName,
          sql: setupSql,
          allow_multi_statement: true,
        },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 280, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "seed" }],
    variables: [],
  });
  await runToCompletion(page, setup.dagId);

  // sql_export -> file_import for CSV append and XLSX truncate_insert, then
  // SQL Execute nodes count the imported rows in each target table.
  const roundTrip = await createPublishedTask(page, `E2E file import round trip ${stamp}`, {
    nodes: [
      startNode(),
      {
        id: "export_csv",
        display_name: "Export CSV",
        operator: "sql_export",
        config: {
          data_source: sourceName,
          format: "csv",
          sql: `SELECT id, name FROM ${sourceTable} ORDER BY id`,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 240, y: 40 },
      },
      {
        id: "import_csv",
        display_name: "Import CSV",
        operator: "file_import",
        config: {
          data_source: sourceName,
          source_path: "{{ xcom.export_csv.output_path }}",
          file_format: "auto",
          target_table: `public.${csvTarget}`,
          write_mode: "append",
          batch_size: 1,
          max_rows: 1000,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 480, y: 40 },
      },
      {
        id: "verify_csv",
        display_name: "Count CSV rows",
        operator: "sql_execute",
        config: {
          data_source: sourceName,
          sql: `SELECT count(*) FROM public.${csvTarget}`,
          fetch_mode: "scalar",
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 720, y: 40 },
      },
      {
        id: "export_xlsx",
        display_name: "Export XLSX",
        operator: "sql_export",
        config: {
          data_source: sourceName,
          format: "xlsx",
          sheets: [
            {
              name: "Orders",
              sql: `SELECT id, name FROM ${sourceTable} ORDER BY id`,
            },
          ],
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 240, y: 220 },
      },
      {
        id: "import_xlsx",
        display_name: "Import XLSX",
        operator: "file_import",
        config: {
          data_source: sourceName,
          source_path: "{{ xcom.export_xlsx.output_path }}",
          file_format: "auto",
          sheet_name: "Orders",
          target_table: `public.${xlsxTarget}`,
          write_mode: "truncate_insert",
          batch_size: 1000,
          max_rows: 1000,
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 480, y: 220 },
      },
      {
        id: "verify_xlsx",
        display_name: "Count XLSX rows",
        operator: "sql_execute",
        config: {
          data_source: sourceName,
          sql: `SELECT count(*) FROM public.${xlsxTarget}`,
          fetch_mode: "scalar",
        },
        pass_output_to_downstream: true,
        inputs: [],
        position: { x: 720, y: 220 },
      },
    ],
    edges: [
      { source: "start", target: "export_csv" },
      { source: "export_csv", target: "import_csv" },
      { source: "import_csv", target: "verify_csv" },
      { source: "start", target: "export_xlsx" },
      { source: "export_xlsx", target: "import_xlsx" },
      { source: "import_xlsx", target: "verify_xlsx" },
    ],
    variables: [],
  });

  const { runId, body } = await runToCompletion(page, roundTrip.dagId);
  expect(body.status).toBe("success");

  const csvImport = attemptId(body, "import_csv");
  const xlsxImport = attemptId(body, "import_xlsx");
  const csvValues = await xcomValues(page, runId, csvImport);
  expect(csvValues.rows_imported).toBe(2);
  expect(csvValues.target_table).toBe(`public.${csvTarget}`);
  expect(String(csvValues.source_path)).toMatch(/^export-\d+\.csv$/);
  const xlsxValues = await xcomValues(page, runId, xlsxImport);
  expect(xlsxValues.rows_imported).toBe(2);
  expect(xlsxValues.target_table).toBe(`public.${xlsxTarget}`);
  expect(String(xlsxValues.source_path)).toMatch(/^export-\d+\.xlsx$/);
  const csvCount = await xcomValues(page, runId, attemptId(body, "verify_csv"));
  expect(Number(csvCount.scalar)).toBe(3);
  const xlsxCount = await xcomValues(page, runId, attemptId(body, "verify_xlsx"));
  expect(Number(xlsxCount.scalar)).toBe(2);

  // AC-4: palette category, badge, inspector form, XCom hint, and guide entry.
  await page.goto(`/tasks/${roundTrip.dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(7);
  const palette = page.getByTestId("operator-palette");
  await palette.getByTestId("operator-palette-search").fill("file import");
  const paletteItem = palette.getByTestId("operator-palette-item-file_import");
  await expect(paletteItem).toBeVisible();
  await expect(paletteItem).toContainText("File Import");
  await expect(palette.getByText("Database", { exact: true })).toBeVisible();
  await palette.getByTestId("operator-palette-search").fill("");
  await expect(paletteItem).toBeVisible();
  await expect(
    palette.getByTestId("operator-palette-item-sql_export"),
  ).toBeVisible();
  await expect(palette.getByText("Database", { exact: true })).toBeVisible();

  await page.getByTestId("operator-node-import_csv").click();
  const inspector = page.locator("#design-inspector");
  await expect(inspector).toContainText("File Import");
  for (const field of [
    "data_source",
    "source_path",
    "file_format",
    "sheet_name",
    "delimiter",
    "encoding",
    "target_table",
    "write_mode",
    "column_mapping",
    "batch_size",
    "max_rows",
  ]) {
    await expect(inspector.locator(`[data-field="${field}"]`), field).toBeVisible();
  }
  const accent = await page
    .locator("#design-inspector")
    .getByTestId("inspector-header-stripe")
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(accent).toBe("rgb(14, 116, 144)");

  await inspector.getByRole("tab", { name: "Advanced" }).click();
  const hint = page.getByTestId("inspector-xcom-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("rows_imported");
  await expect(hint).toContainText("target_table");
  await expect(hint).toContainText("source_path");

  await page.goto("/operator-guide?operator=file_import");
  const guide = page.getByTestId("guide-operator-detail");
  await expect(guide.getByRole("heading", { name: "File Import", level: 2 })).toBeVisible();
  await expect(guide).toContainText("source_path");
  await expect(guide).toContainText("truncate_insert");
  await expect(guide).toContainText("max_rows");
  await expect(guide).toContainText("rows_imported");
});
