import { readFile } from "node:fs/promises";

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

test("run artifacts list and download exact binary bytes through the BFF", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const name = `E2E run artifacts ${Date.now()}`;
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 2 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  const code = [
    "import os",
    "from pathlib import Path",
    "root = Path(os.environ['TASKOPS_RUN_DIR'])",
    "assert root.is_dir()",
    "(root / 'report.xlsx').write_bytes(b'PK\\x03\\x04' + bytes(range(256)) * 2)",
    "(root / 'notes.csv').write_text('id,value\\n1,alpha\\n', encoding='utf-8')",
  ].join("\n");
  const version = await page.request.post(`/api/dags/${dagId}/versions`, {
    data: {
      definition: {
        nodes: [
          {
            id: "export",
            display_name: "export",
            operator: "python",
            config: { code },
          },
        ],
        edges: [],
      },
    },
  });
  expect(version.status()).toBe(201);

  const triggered = await page.request.post(`/api/dags/${dagId}/trigger`, {
    data: {},
  });
  expect(triggered.status()).toBe(201);
  const runId = (await triggered.json()).id as number;

  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe("success");

  await page.goto(`/runs/${runId}`);
  await expect(page.getByRole("tab", { name: "Artifacts" })).toBeVisible();
  await expect(page.getByTestId("artifacts-badge")).toHaveText("2");

  await page.getByRole("tab", { name: "Artifacts" }).click();
  const artifacts = page.getByTestId("run-artifacts");
  await expect(artifacts).toContainText("notes.csv");
  await expect(artifacts).toContainText("report.xlsx");
  await expect(artifacts).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

  const expectedBytes = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
    Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
  ]);

  const direct = await page.request.get(
    `/api/runs/${runId}/artifacts/report.xlsx`,
  );
  expect(direct.status()).toBe(200);
  expect(direct.headers()["content-disposition"]).toBe(
    'attachment; filename="report.xlsx"',
  );
  expect(direct.headers()["x-content-type-options"]).toBe("nosniff");
  expect(direct.headers()["content-length"]).toBe(String(expectedBytes.length));
  expect(direct.headers()["content-type"]).toContain(
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  expect(Buffer.compare(await direct.body(), expectedBytes)).toBe(0);

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download report.xlsx" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("report.xlsx");
  const downloadPath = await download.path();
  expect(downloadPath).toBeTruthy();
  expect(Buffer.compare(await readFile(downloadPath!), expectedBytes)).toBe(0);
});
