import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

function node(
  id: string,
  operator: string,
  config: Record<string, unknown>,
  position: { x: number; y: number },
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    display_name: id,
    operator,
    config,
    pass_output_to_downstream: false,
    inputs: [],
    position,
    ...extra,
  };
}

function parseColor(value: string): [number, number, number, number] {
  const srgb = value.match(/^color\(srgb\s+([^)]+)\)$/);
  if (srgb) {
    const parts = srgb[1].split(/[\s/]+/).filter(Boolean).map(Number);
    return [parts[0] * 255, parts[1] * 255, parts[2] * 255, parts[3] ?? 1];
  }
  const match = value.match(/rgba?\(([^)]+)\)/);
  if (!match) throw new Error(`unexpected color: ${value}`);
  const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

function relativeLuminance([red, green, blue]: [number, number, number, number]) {
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
}

function contrastRatio(foreground: string, background: string) {
  const light = Math.max(
    relativeLuminance(parseColor(foreground)),
    relativeLuminance(parseColor(background)),
  );
  const dark = Math.min(
    relativeLuminance(parseColor(foreground)),
    relativeLuminance(parseColor(background)),
  );
  return (light + 0.05) / (dark + 0.05);
}

test("light-theme Test this node button has strong contrast and a compact header footprint", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E light try button ${Date.now()}`, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  const definition = {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }, { display_name: "Start" }),
      node(
        "job",
        "bash",
        { command: "echo light-theme-try" },
        { x: 300, y: 120 },
        { display_name: "Job" },
      ),
    ],
    edges: [{ source: "start", target: "job" }],
    variables: [],
  };
  await json(
    await page.request.put(`/api/dags/${dagId}/draft`, {
      data: { definition },
    }),
  );

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.getByTestId("operator-node-job").click();

  const inspector = page.locator("#design-inspector");
  const button = inspector.getByRole("button", { name: "Test this node" });
  await expect(button).toBeVisible();
  const metrics = await button.evaluate((element) => {
    const buttonEl = element as HTMLButtonElement;
    const style = getComputedStyle(buttonEl);
    const header = document.querySelector("#design-inspector .inspector-header");
    const title = document.querySelector("#design-inspector .inspector-header__title");
    const actions = document.querySelector("#design-inspector .inspector-header__actions");
    const box = buttonEl.getBoundingClientRect();
    const textNode = Array.from(buttonEl.childNodes).find(
      (node): node is Text =>
        node.nodeType === Node.TEXT_NODE &&
        (node.textContent ?? "").includes("Test this node"),
    );
    const range = document.createRange();
    if (textNode) range.selectNodeContents(textNode);
    const textBox = textNode ? range.getBoundingClientRect() : null;
    const iconBox = buttonEl.querySelector("svg")?.getBoundingClientRect();
    return {
      color: style.color,
      backgroundColor: style.backgroundColor,
      borderColor: style.borderTopColor,
      width: box.width,
      height: box.height,
      fontSize: Number.parseFloat(style.fontSize),
      label: textNode?.textContent?.trim() ?? "",
      textWidth: textBox?.width ?? 0,
      iconWidth: iconBox?.width ?? 0,
      headerRight: header?.getBoundingClientRect().right ?? 0,
      titleRight: title?.getBoundingClientRect().right ?? 0,
      actionsLeft: actions?.getBoundingClientRect().left ?? 0,
      actionsRight: actions?.getBoundingClientRect().right ?? 0,
      titleWidth: title?.getBoundingClientRect().width ?? 0,
    };
  });
  const [red, green, blue, alpha] = parseColor(metrics.backgroundColor);
  expect(alpha, `background ${metrics.backgroundColor}`).toBe(1);
  expect(`${red},${green},${blue}`).not.toBe("0,0,0");
  expect(contrastRatio(metrics.color, metrics.backgroundColor)).toBeGreaterThanOrEqual(4.5);
  expect(parseColor(metrics.borderColor)[3]).toBe(1);
  // The label renders in the host's fallback sans font, and DejaVu Sans on the
  // Linux CI runner is wider than the fonts local dev machines resolve to.
  // Bound the non-text chrome (icon + gap + padding + border) instead of the
  // absolute width so compactness does not depend on font metrics.
  expect(metrics.label).toBe("Test this node");
  expect(metrics.fontSize).toBeLessThanOrEqual(12);
  expect(metrics.iconWidth).toBeLessThanOrEqual(12.5);
  const chromeWidth = metrics.width - metrics.textWidth;
  expect(chromeWidth).toBeGreaterThanOrEqual(metrics.iconWidth);
  expect(chromeWidth).toBeLessThanOrEqual(36);
  expect(metrics.height).toBeLessThanOrEqual(30);
  expect(metrics.titleRight).toBeLessThanOrEqual(metrics.actionsLeft + 0.5);
  expect(metrics.actionsRight).toBeLessThanOrEqual(metrics.headerRight + 0.5);
  expect(metrics.titleWidth).toBeGreaterThanOrEqual(80);
});

test("390px Run Artifacts panel stays inside the viewport and forwards Content-Length", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E mobile artifacts ${Date.now()}`, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  const code = [
    "import os",
    "from pathlib import Path",
    "root = Path(os.environ['TASKOPS_RUN_DIR'])",
    "(root / 'report.xlsx').write_bytes(b'PK\\x03\\x04' + bytes(range(256)) * 2)",
    "(root / 'notes.csv').write_text('id,value\\n1,alpha\\n', encoding='utf-8')",
    "(root / 'long-folder-name-for-mobile-cards').mkdir(exist_ok=True)",
    "(root / 'long-folder-name-for-mobile-cards' / 'very-long-artifact-file-name-for-390px.csv').write_text('a,b\\n1,2\\n', encoding='utf-8')",
  ].join("\n");
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: {
        definition: {
          nodes: [
            node("export", "python", { mode: "inline", code }, { x: 80, y: 80 }),
          ],
          edges: [],
          variables: [],
        },
      },
    }),
  );
  const triggered = await json(
    await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} }),
  );
  const runId = triggered.id as number;
  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${runId}`)).json();
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe("success");

  const expectedBytes = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
    Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
  ]);
  const direct = await page.request.get(
    `/api/runs/${runId}/artifacts/report.xlsx`,
  );
  expect(direct.status()).toBe(200);
  expect(direct.headers()["content-length"]).toBe(String(expectedBytes.length));
  expect(direct.headers()["content-disposition"]).toBe(
    'attachment; filename="report.xlsx"',
  );
  expect(Buffer.compare(await direct.body(), expectedBytes)).toBe(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/runs/${runId}`);
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await expect(page.getByTestId("run-artifacts")).toContainText("report.xlsx");
  await expect(page.getByTestId("artifact-row")).toHaveCount(3);

  const metrics = await page.evaluate(() => {
    const rect = (element: Element | null) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const title = document.querySelector<HTMLElement>(".run-console__title");
    const spans = title
      ? Array.from(title.querySelectorAll<HTMLElement>(":scope > span"))
      : [];
    const artifacts = document.querySelector<HTMLElement>(
      '[data-testid="run-artifacts"]',
    );
    const wrap = document.querySelector<HTMLElement>(".run-artifacts__table-wrap");
    const table = document.querySelector<HTMLElement>(".run-artifacts__table");
    const row = document.querySelector<HTMLElement>('[data-testid="artifact-row"]');
    return {
      viewport: window.innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      header: rect(document.querySelector(".run-console__header")),
      title: rect(title),
      titleScrollWidth: title?.scrollWidth ?? 0,
      titleClientWidth: title?.clientWidth ?? 0,
      titleText: title?.textContent ?? "",
      titleSpans: spans.map((span) => ({
        text: span.textContent ?? "",
        rect: rect(span),
      })),
      artifacts: rect(artifacts),
      artifactsScrollWidth: artifacts?.scrollWidth ?? 0,
      artifactsClientWidth: artifacts?.clientWidth ?? 0,
      wrap: rect(wrap),
      wrapScrollWidth: wrap?.scrollWidth ?? 0,
      wrapClientWidth: wrap?.clientWidth ?? 0,
      table: rect(table),
      rowDisplay: row ? getComputedStyle(row).display : "",
    };
  });
  expect(metrics.viewport).toBe(390);
  expect(metrics.documentScrollWidth).toBeLessThanOrEqual(390);
  expect(metrics.titleText).toContain("Run artifacts");
  expect(metrics.titleText).toContain("3 files");
  expect(metrics.header).not.toBeNull();
  expect(metrics.title).not.toBeNull();
  expect(metrics.title!.right).toBeLessThanOrEqual(metrics.header!.right + 0.5);
  expect(metrics.title!.left).toBeGreaterThanOrEqual(metrics.header!.left - 0.5);
  expect(metrics.titleScrollWidth).toBeLessThanOrEqual(metrics.titleClientWidth + 1);
  for (const span of metrics.titleSpans) {
    expect(span.rect).not.toBeNull();
    expect(span.rect!.right, span.text).toBeLessThanOrEqual(metrics.title!.right + 0.5);
  }
  expect(metrics.artifactsScrollWidth).toBeLessThanOrEqual(
    metrics.artifactsClientWidth + 1,
  );
  expect(metrics.wrapScrollWidth).toBeLessThanOrEqual(metrics.wrapClientWidth + 1);
  expect(metrics.wrapScrollWidth).toBeLessThanOrEqual(metrics.artifacts!.width + 1);
  expect(metrics.table!.right).toBeLessThanOrEqual(metrics.wrap!.right + 0.5);
  expect(metrics.rowDisplay).toBe("block");
});

test("switching short_circuit from SQL to template clears hidden run limits and publishes", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E short-circuit switch ${Date.now()}`, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  const definition = {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }, { display_name: "Start" }),
      node(
        "gate",
        "short_circuit",
        {
          mode: "sql",
          data_source: "",
          sql: "SELECT 1",
          check_mode: "row_exists",
          timeout_seconds: 30,
          max_retries: 2,
          retry_delay_seconds: 5,
          retry_exponential_backoff: true,
        },
        { x: 300, y: 120 },
        { display_name: "Gate" },
      ),
    ],
    edges: [{ source: "start", target: "gate" }],
    variables: [],
  };
  await json(
    await page.request.put(`/api/dags/${dagId}/draft`, {
      data: { definition },
    }),
  );

  await page.goto(`/tasks/${dagId}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await page.getByTestId("operator-node-gate").click();
  const inspector = page.locator("#design-inspector");
  await chooseSelect(
    inspector.locator('[data-field="mode"]').getByRole("combobox"),
    "Template value (inline)",
  );
  await expect(inspector.locator('[data-field="template"]')).toBeVisible();
  await expect(inspector.locator('[data-field="upstream_node_id"]')).toHaveCount(0);
  await inspector.locator('[data-field="template"] input').fill("{{ var.enabled }}");

  await page.getByRole("button", { name: "Publish version" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Publish v1" })).toBeVisible();
  await dialog.getByRole("button", { name: "Publish v1", exact: true }).click();
  await expect(page.getByText("Published v1", { exact: true })).toBeVisible({
    timeout: 20_000,
  });

  const versions = (await json(
    await page.request.get(`/api/dags/${dagId}/versions`),
  )) as Array<{ version: number; definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } }>;
  const version = versions.find((row) => row.version === 1);
  expect(version).toBeTruthy();
  const gate = version!.definition.nodes.find((item) => item.id === "gate");
  expect(gate?.config.mode).toBe("template");
  expect(gate?.config.template).toBe("{{ var.enabled }}");
  for (const key of [
    "timeout_seconds",
    "max_retries",
    "retry_delay_seconds",
    "retry_exponential_backoff",
  ]) {
    expect(Object.prototype.hasOwnProperty.call(gate?.config, key), key).toBe(false);
  }
});
