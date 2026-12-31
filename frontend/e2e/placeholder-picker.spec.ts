import { expect, test, type APIRequestContext, type APIResponse, type Page } from "@playwright/test";
import path from "node:path";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const SHOT_DIR = process.env.PLACEHOLDER_PICKER_SHOT_DIR ?? "";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json<T = Record<string, unknown>>(response: APIResponse): Promise<T> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json() as Promise<T>;
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((next) => {
    window.localStorage.setItem("task-orchestrator-theme", next);
    document.documentElement.classList.toggle("dark", next === "dark");
    document.documentElement.dataset.theme = next;
    document.documentElement.style.colorScheme = next;
  }, theme);
  await page.waitForTimeout(100);
}

async function maybeShot(page: Page, filename: string) {
  if (!SHOT_DIR) return;
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
}

async function assertElementContrast(
  page: Page,
  selector: string,
  minRatio: number,
  label: string,
) {
  const result = await page.evaluate(
    ({ sel, isDarkFallback }) => {
      function parseRgba(input: string): [number, number, number, number] {
        const match = input.match(
          /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i,
        );
        if (!match) return [0, 0, 0, 0];
        return [
          Number(match[1]),
          Number(match[2]),
          Number(match[3]),
          match[4] === undefined ? 1 : Number(match[4]),
        ];
      }
      function blend(
        fg: [number, number, number, number],
        bg: [number, number, number],
      ): [number, number, number] {
        const a = fg[3];
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
        ];
      }
      function effectiveBg(el: Element): [number, number, number] {
        const chain: [number, number, number, number][] = [];
        let cur: Element | null = el;
        while (cur) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg[3] > 0) chain.push(bg);
          if (bg[3] >= 0.999) break;
          cur = cur.parentElement;
        }
        let acc: [number, number, number] = isDarkFallback ? [9, 9, 11] : [255, 255, 255];
        for (let i = chain.length - 1; i >= 0; i--) {
          acc = blend(chain[i], acc);
        }
        return acc;
      }
      function lum([r, g, b]: [number, number, number]): number {
        const ch = (c: number) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      }
      const el = document.querySelector(sel);
      if (!el) return { found: false as const };
      const style = getComputedStyle(el);
      const bg = effectiveBg(el);
      const fgRgba = parseRgba(style.color);
      const fg = blend(fgRgba, bg);
      const l1 = Math.max(lum(fg), lum(bg));
      const l2 = Math.min(lum(fg), lum(bg));
      return {
        found: true as const,
        ratio: Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2)),
        fg: style.color,
        bg: `rgb(${Math.round(bg[0])}, ${Math.round(bg[1])}, ${Math.round(bg[2])})`,
      };
    },
    {
      sel: selector,
      isDarkFallback: await page.evaluate(() => document.documentElement.classList.contains("dark")),
    },
  );
  expect(result.found, `${label}: element not found (${selector})`).toBe(true);
  if (result.found) {
    expect(
      result.ratio,
      `${label}: contrast ${result.ratio}:1 < ${minRatio}:1 (fg=${result.fg}, bg=${result.bg})`,
    ).toBeGreaterThanOrEqual(minRatio);
  }
}

async function assertInViewport(page: Page, selector: string, label: string) {
  const rect = await page.locator(selector).boundingBox();
  const vp = page.viewportSize()!;
  expect(rect, `${label}: missing bounding box`).not.toBeNull();
  expect(rect!.x, `${label}: clipped left`).toBeGreaterThanOrEqual(0);
  expect(rect!.y, `${label}: clipped top`).toBeGreaterThanOrEqual(0);
  expect(rect!.x + rect!.width, `${label}: clipped right`).toBeLessThanOrEqual(vp.width);
  expect(rect!.y + rect!.height, `${label}: clipped bottom`).toBeLessThanOrEqual(vp.height - 4);
}

async function cleanupById(request: APIRequestContext, url: string) {
  try {
    await request.delete(url);
  } catch {
    // Best effort cleanup for synthetic E2E fixtures.
  }
}

test("{x} placeholder picker works across templateable fields, 4 groups, cursor insertion, Python SDK hints, Light/Dark themes, and read-only mode", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = `${Date.now()}`;
  const secretKey = `E2E_PLACEHOLDER_SECRET_${suffix}`;
  const secretValue = `never-leak-${suffix}-xyz`;
  const taskVarKey = `E2E_PLACEHOLDER_PREFIX_${suffix}`;

  await signIn(page);

  let dagId: number | null = null;
  let secretVarId: number | null = null;

  try {
    const createdVar = await json<{ id: number }>(
      await page.request.post("/api/variables", {
        data: {
          key: secretKey,
          value: secretValue,
          is_secret: true,
          description: "E2E secret token",
          team_id: null,
        },
      }),
    );
    secretVarId = createdVar.id;

    const dag = await json<{ id: number }>(
      await page.request.post("/api/dags", {
        data: { name: `E2E Placeholder Picker ${suffix}`, concurrency: 1 },
      }),
    );
    dagId = dag.id;

    const draftResp = await page.request.put(`/api/dags/${dagId}/draft`, {
      data: {
        definition: {
          nodes: [
            {
              id: "start",
              display_name: "Start",
              operator: "start",
              config: {},
              inputs: [{ name: "region", type: "string", required: false }],
              position: { x: 40, y: 180 },
            },
            {
              id: "exp1",
              display_name: "Export Orders",
              operator: "sql_export",
              config: {
                data_source: "",
                format: "csv",
                filename: "orders_.csv",
                sql: "SELECT 1",
              },
              pass_output_to_downstream: true,
              inputs: [],
              position: { x: 260, y: 60 },
            },
            {
              id: "zip1",
              display_name: "Compress",
              operator: "file_compress",
              config: {
                action: "compress",
                format: "zip",
                source_paths: "exports/.csv",
                output_path: "archives/bundle.zip",
              },
              pass_output_to_downstream: true,
              inputs: [],
              position: { x: 500, y: 60 },
            },
            {
              id: "email1",
              display_name: "Send Report",
              operator: "send_email",
              config: {
                smtp_connection: "",
                to: "ops@example.com",
                subject: "Daily Report ",
                body_html: "<p>Hi team</p>",
              },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 740, y: 60 },
            },
            {
              id: "sql1",
              display_name: "Run SQL",
              operator: "sql_execute",
              config: { data_source: "", sql: "SELECT '' AS note", fetch_mode: "scalar" },
              pass_output_to_downstream: true,
              inputs: [],
              position: { x: 260, y: 240 },
            },
            {
              id: "py1",
              display_name: "Python Step",
              operator: "python",
              config: { mode: "inline", code: "x = \"\"\nprint(x)" },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 500, y: 240 },
            },
          ],
          edges: [
            { source: "start", target: "exp1" },
            { source: "exp1", target: "zip1" },
            { source: "zip1", target: "email1" },
            { source: "start", target: "sql1" },
            { source: "sql1", target: "py1" },
          ],
          variables: [{ name: taskVarKey, value: "acme" }],
        },
      },
    });
    expect(draftResp.status()).toBe(200);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/tasks/${dagId}/design`);
    await expect(page.getByTestId("operator-node-exp1")).toBeVisible();

    // 1. sql_export: {x} ONLY on templateable fields (filename & SQL), NOT on data_source/format/encoding/allow_download.
    await page.getByTestId("operator-node-exp1").click();
    const inspector = page.locator("#design-inspector");
    await expect(inspector.locator('[data-field="filename"] [data-testid="placeholder-picker-trigger"]')).toBeVisible();
    await expect(inspector.locator('[data-field="sql"] [data-testid="placeholder-picker-trigger"]')).toBeVisible();
    for (const nonTpl of ["data_source", "format", "encoding", "allow_download"]) {
      await expect(
        inspector.locator(`[data-field="${nonTpl}"] [data-testid="placeholder-picker-trigger"]`),
      ).toHaveCount(0);
    }

    // Open {x} popover on sql_export Filename; verify 4 groups, search, secret masking, viewport bounds, Light & Dark themes.
    const filenameInput = inspector.locator('[data-field="filename"] input');
    await filenameInput.click();
    await filenameInput.evaluate((el: HTMLInputElement) => el.setSelectionRange(7, 7));
    await inspector.locator('[data-field="filename"] [data-testid="placeholder-picker-trigger"]').click();

    const popover = page.getByTestId("placeholder-picker-popover");
    await expect(popover).toBeVisible();
    await expect(popover.getByTestId("placeholder-group-macros")).toBeVisible();
    await expect(popover.getByTestId("placeholder-group-inputs")).toBeVisible();
    await expect(popover.getByTestId("placeholder-group-variables")).toBeVisible();
    await expect(popover).toContainText(secretKey);
    await expect(popover).toContainText("Secret");
    await expect(popover).toContainText(taskVarKey);
    await expect(popover).not.toContainText(secretValue);

    await assertInViewport(page, '[data-testid="placeholder-picker-popover"]', "sql_export light popover");
    await setTheme(page, "light");
    await assertElementContrast(page, '[data-testid="placeholder-picker-trigger"]', 4.5, "trigger light");
    await assertElementContrast(page, '[data-testid="placeholder-picker-popover"] .placeholder-picker-popover__code', 4.5, "popover code light");
    await maybeShot(page, "placeholder-picker-sql-export-light.png");

    await setTheme(page, "dark");
    await assertElementContrast(page, '[data-testid="placeholder-picker-trigger"]', 4.5, "trigger dark");
    await assertElementContrast(page, '[data-testid="placeholder-picker-popover"] .placeholder-picker-popover__code', 4.5, "popover code dark");
    await maybeShot(page, "placeholder-picker-sql-export-dark.png");
    await setTheme(page, "light");

    // Search filters to Date & Run only.
    const search = popover.getByTestId("placeholder-picker-search");
    await search.fill("ds_nodash");
    await expect(popover.getByTestId("placeholder-group-macros")).toBeVisible();
    await expect(popover.getByTestId("placeholder-group-inputs")).toHaveCount(0);
    await expect(popover.getByTestId("placeholder-group-variables")).toHaveCount(0);

    // Click {{ ds_nodash }} -> inserts at cursor midpoint "orders_|.csv".
    await popover.getByRole("button", { name: /\{\{ ds_nodash \}\}/ }).click();
    await expect(popover).toBeHidden();
    await expect(filenameInput).toHaveValue("orders_{{ ds_nodash }}.csv");
    await expect(page.getByRole("button", { name: "Save draft" })).toBeEnabled();

    // 2. file_compress: {x} on source_paths & output_path, NOT action/format/overwrite/allow_download.
    await page.getByTestId("operator-node-zip1").click();
    await expect(inspector.locator('[data-field="source_paths"] [data-testid="placeholder-picker-trigger"]')).toBeVisible();
    await expect(inspector.locator('[data-field="output_path"] [data-testid="placeholder-picker-trigger"]')).toBeVisible();
    for (const nonTpl of ["action", "format", "overwrite", "allow_download"]) {
      await expect(
        inspector.locator(`[data-field="${nonTpl}"] [data-testid="placeholder-picker-trigger"]`),
      ).toHaveCount(0);
    }

    // TextArea midpoint insertion with Upstream XCom from exp1 (sql_export -> output_path).
    const sourcePaths = inspector.locator('[data-field="source_paths"] textarea');
    await sourcePaths.click();
    await sourcePaths.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
    await inspector.locator('[data-field="source_paths"] [data-testid="placeholder-picker-trigger"]').click();
    await expect(popover).toBeVisible();
    await expect(popover.getByTestId("placeholder-group-xcom")).toContainText("output_path");
    await expect(popover.getByTestId("placeholder-group-xcom")).toContainText("row_count");
    await assertInViewport(page, '[data-testid="placeholder-picker-popover"]', "file_compress popover");
    await maybeShot(page, "placeholder-picker-file-compress-xcom-light.png");
    await popover.getByRole("button", { name: /\{\{ xcom\.exp1\.output_path \}\}/ }).click();
    await expect(sourcePaths).toHaveValue("exports/{{ xcom.exp1.output_path }}.csv");

    // 3. send_email: {x} on Subject, Body, To, Cc, Bcc, Attachments, NOT smtp_connection.
    await page.getByTestId("operator-node-email1").click();
    for (const tpl of ["to", "cc", "bcc", "subject", "body_html", "attachments"]) {
      await expect(
        inspector.locator(`[data-field="${tpl}"] [data-testid="placeholder-picker-trigger"]`),
      ).toBeVisible();
    }
    await expect(
      inspector.locator('[data-field="smtp_connection"] [data-testid="placeholder-picker-trigger"]'),
    ).toHaveCount(0);

    // Insert into Subject input and Body HtmlMessageEditor (Write mode).
    await inspector.locator('[data-field="subject"] [data-testid="placeholder-picker-trigger"]').click();
    await popover.getByRole("button", { name: /\{\{ ds \}\}/ }).first().click();
    await expect(inspector.locator('[data-field="subject"] input')).toHaveValue("Daily Report {{ ds }}");

    await inspector.locator('[data-field="body_html"] [data-testid="placeholder-picker-trigger"]').click();
    await expect(popover).toBeVisible();
    await popover.getByRole("button", { name: /\{\{ input\.region \}\}/ }).click();
    await expect(inspector.locator('[data-field="body_html"] [contenteditable="true"]')).toContainText(
      "{{ input.region }}",
    );

    // 4. sql_execute: SourceEditor {x} + CodeMirror {{ autocomplete includes Date & Run macros.
    await page.getByTestId("operator-node-sql1").click();
    const sqlCm = inspector.locator('[data-field="sql"] .cm-content');
    await sqlCm.click();
    await page.keyboard.press("End");
    await inspector.locator('[data-field="sql"] [data-testid="placeholder-picker-trigger"]').click();
    await popover.getByRole("button", { name: /\{\{ yesterday_ds \}\}/ }).click();
    await expect(sqlCm).toContainText("{{ yesterday_ds }}");

    // Also verify CodeMirror {{ autocomplete lists Date & Run macros.
    await sqlCm.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" {{ ");
    const cmList = page.locator(".cm-tooltip-autocomplete");
    await expect(cmList).toBeVisible();
    await expect(cmList).toContainText("Date & Run");
    await expect(cmList).toContainText("ds_nodash");
    await page.keyboard.press("Escape");

    // 5. python: SourceEditor {x} shows Python SDK tip + taskops.variable() & taskops.xcom() + {{ }} secondary action.
    await page.getByTestId("operator-node-py1").click();
    const pyCm = inspector.locator('[data-field="code"] .cm-content');
    await pyCm.click();
    await inspector.locator('[data-field="code"] [data-testid="placeholder-picker-trigger"]').click();
    await expect(popover.getByTestId("placeholder-picker-python-tip")).toBeVisible();
    await expect(popover).toContainText(`taskops.variable("${secretKey}")`);
    await expect(popover).toContainText('taskops.xcom("sql1", "scalar")');
    await setTheme(page, "dark");
    await maybeShot(page, "placeholder-picker-python-dark.png");
    await setTheme(page, "light");
    await maybeShot(page, "placeholder-picker-python-light.png");
    await popover.getByRole("button", { name: /taskops\.xcom\("sql1", "scalar"\)/ }).click();
    await expect(pyCm).toContainText('taskops.xcom("sql1", "scalar")');

    // Escape closes popover when open.
    await inspector.locator('[data-field="code"] [data-testid="placeholder-picker-trigger"]').click();
    await expect(popover).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();

    // Verify Read-only mode hides {x} (publish draft and view published version, or switch node inspection after version view).
    await expect(page.getByText("Unsaved", { exact: true })).toBeVisible();
    const saveDraftResponse = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/dags/${dagId}/draft`) &&
        response.request().method() === "PUT" &&
        response.status() === 200,
    );
    await page.getByRole("button", { name: "Save draft" }).click();
    await saveDraftResponse;
    await expect(page.getByText("Draft saved").last()).toBeVisible();
    await expect(page.getByText("Unsaved", { exact: true })).toHaveCount(0);

    // Trigger publish check via a separate valid task so read-only mode is strictly verified.
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain(secretValue);

    const roDag = await json<{ id: number }>(
      await page.request.post("/api/dags", {
        data: { name: `E2E ReadOnly Check ${suffix}`, concurrency: 1 },
      }),
    );
    const roDagId = roDag.id;
    try {
      await json(
        await page.request.post(`/api/dags/${roDagId}/versions`, {
          data: {
            definition: {
              nodes: [
                {
                  id: "start",
                  display_name: "Start",
                  operator: "start",
                  config: {},
                  inputs: [],
                  position: { x: 40, y: 120 },
                },
                {
                  id: "zip_ro",
                  display_name: "Archive",
                  operator: "file_compress",
                  config: {
                    action: "compress",
                    format: "zip",
                    source_paths: "a.csv",
                    output_path: "a.zip",
                  },
                  pass_output_to_downstream: false,
                  inputs: [],
                  position: { x: 260, y: 120 },
                },
              ],
              edges: [{ source: "start", target: "zip_ro" }],
              variables: [],
            },
          },
        }),
      );
      await page.goto(`/tasks/${roDagId}/design`);
      await expect(page.getByTestId("operator-node-zip_ro")).toBeVisible();
      await page.getByRole("combobox", { name: "Version", exact: true }).click();
      await page.getByRole("option", { name: "v1 (Active)", exact: true }).click();
      await expect(page.getByText("Viewing v1 (Read-only)")).toBeVisible();
      await page.getByTestId("operator-node-zip_ro").click();
      await expect(inspector.locator('[data-field="source_paths"]')).toBeVisible();
      await expect(inspector.locator('[data-testid="placeholder-picker-trigger"]')).toHaveCount(0);
    } finally {
      await cleanupById(page.request, `/api/dags/${roDagId}`);
    }
  } finally {
    if (dagId !== null) await cleanupById(page.request, `/api/dags/${dagId}`);
    if (secretVarId !== null) await cleanupById(page.request, `/api/variables/${secretVarId}`);
  }
});
