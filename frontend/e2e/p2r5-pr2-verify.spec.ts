import { expect, test, type Page } from "@playwright/test";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";
const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function login(page: Page) {
  await page.goto(`${BASE}/login`);
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 });
}

async function createTask(page: Page, name: string, definition?: unknown): Promise<number> {
  const resp = await page.request.post(`${BASE}/api/dags`, {
    data: { name, description: "P2R5-PR2 verify" },
  });
  expect(resp.ok()).toBeTruthy();
  const body = (await resp.json()) as { id: number };
  if (definition) {
    const draftResp = await page.request.put(`${BASE}/api/dags/${body.id}/draft`, {
      data: { definition },
    });
    expect(draftResp.ok()).toBeTruthy();
  }
  return body.id;
}

async function deleteTask(page: Page, id: number) {
  await page.request.delete(`${BASE}/api/dags/${id}`).catch(() => undefined);
}

function parseRgb(color: string): [number, number, number] {
  const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) throw new Error(`Unparseable color: ${color}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function luminance([r, g, b]: [number, number, number]): number {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

function contrastRatio(a: string, b: string): number {
  const la = luminance(parseRgb(a));
  const lb = luminance(parseRgb(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test("P2R5-PR2 full AC verification in Light & Dark modes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);

  const taskName = `E2E P2R5-PR2 ${Date.now()}`;
  const dagId = await createTask(page, taskName, {
    nodes: [
      {
        id: "start",
        operator: "start",
        display_name: "Start",
        pass_output_to_downstream: false,
        config: {},
        inputs: [{ name: "env_choice", type: "select", required: false, sensitive: false, options: [] }],
        position: { x: 80, y: 120 },
      },
      {
        id: "exp_1",
        operator: "sql_export",
        display_name: "Export XLSX",
        pass_output_to_downstream: true,
        config: { data_source: "", format: "xlsx", sheets: [{ name: "S1", sql: "SELECT 1" }] },
        inputs: [],
        position: { x: 320, y: 120 },
      },
      {
        id: "bash_1",
        operator: "bash",
        display_name: "Run Bash",
        pass_output_to_downstream: false,
        config: { command: "echo hi" },
        inputs: [],
        position: { x: 560, y: 120 },
      },
      {
        id: "email_1",
        operator: "send_email",
        display_name: "Send Email",
        pass_output_to_downstream: false,
        config: { smtp_connection: "", to: "a@example.com", subject: "Hi", body_html: "<p>Dark mode legibility check</p>" },
        inputs: [],
        position: { x: 560, y: 280 },
      },
    ],
    edges: [
      { source: "start", target: "exp_1" },
      { source: "exp_1", target: "bash_1" },
      { source: "exp_1", target: "email_1" },
    ],
    variables: [{ name: "REPORT_TAG", value: "daily" }],
  });

  try {
    await page.goto(`${BASE}/tasks/${dagId}/design`);
    await expect(page.getByTestId("design-canvas")).toBeVisible({ timeout: 20_000 });

    // 1. Zoom-out disabled at 35%.
    const zoomOut = page.getByRole("button", { name: "Zoom out", exact: true });
    const resetZoom = page.getByRole("button", { name: "Reset zoom to 100%", exact: true });
    await expect
      .poll(
        async () => {
          if (await zoomOut.isDisabled()) return true;
          try {
            await zoomOut.click({ timeout: 1_000 });
          } catch (error) {
            // React Flow animates zoomOut over 150ms, so the button can disable mid-click.
            if (await zoomOut.isDisabled()) return true;
            throw error;
          }
          return await zoomOut.isDisabled();
        },
        { timeout: 10_000, intervals: [200] },
      )
      .toBe(true);
    await expect(zoomOut).toBeDisabled();
    await expect(resetZoom).toHaveText("35%");
    await resetZoom.click();
    await expect(resetZoom).toHaveText("100%");

    // 2. Start node comma typing & Config tab red dot.
    await page.locator('[data-id="start"]').click();
    const inspector = page.locator("#design-inspector");
    const optionsInput = inspector.getByLabel("Options", { exact: true });
    await optionsInput.click();
    await page.keyboard.type("alpha, beta, gamma", { delay: 15 });
    await expect(optionsInput).toHaveValue("alpha, beta, gamma");
    await optionsInput.blur();
    await expect(optionsInput).toHaveValue("alpha, beta, gamma");

    // Empty new input triggers red dot on Config tab.
    await inspector.getByTestId("start-input-add").click();
    const configTab = inspector.getByRole("tab", { name: "Config" });
    await expect(configTab).toHaveAttribute("data-tab-error", "true");

    // 3. Bash node: EnvVarsEditor invalid key, duplicate, orphan row preserved across tab switch,
    //    unique FieldHelpTip aria-labels, collapsed error dot A11y, scrim backdrop-filter.
    await page.locator('[data-id="bash_1"]').click();
    await inspector.getByRole("button", { name: "Expand" }).click();
    const scrim = page.locator(".source-editor-scrim");
    await expect(scrim).toBeVisible();
    const backdrop = await scrim.evaluate((el) => getComputedStyle(el).backdropFilter);
    expect(backdrop).toContain("blur(4px)");
    await page.keyboard.press("Escape");
    await expect(scrim).toHaveCount(0);

    // Unique FieldHelpTip aria-labels on Config tab.
    const helpLabels = await inspector
      .getByTestId("field-help-trigger")
      .evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    expect(helpLabels.length).toBeGreaterThan(0);
    expect(helpLabels.every((l) => l && l.startsWith("Help for "))).toBe(true);
    expect(new Set(helpLabels).size).toBe(helpLabels.length);

    // Switch to Advanced, test EnvVarsEditor invalid key + orphan row preservation.
    await inspector.getByRole("tab", { name: "Advanced" }).click();
    const envBlock = inspector.locator("section.inspector-block").filter({ hasText: "Environment" });
    await envBlock.getByRole("button", { name: "Environment" }).click();
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment key 1").fill("1BAD");
    await expect(envBlock.getByTestId("env-kv-row-0").getByRole("alert")).toContainText("letters, digits, and underscores");
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment value 2").fill("keep-me");
    await expect(envBlock.getByTestId("env-kv-row-1").getByRole("alert")).toContainText("Key is required.");

    // Switch to Config and back to Advanced: orphan row must still be there!
    await inspector.getByRole("tab", { name: "Config" }).click();
    await expect(inspector.getByRole("tab", { name: "Advanced" })).toHaveAttribute("data-tab-error", "true");
    await inspector.getByRole("tab", { name: "Advanced" }).click();
    await expect(envBlock.getByLabel("Environment value 2")).toHaveValue("keep-me");

    // Collapsed section red-dot accessible name check.
    const runLimits = inspector.locator("section.inspector-block").filter({ hasText: "Run limits" });
    await runLimits.getByLabel("Timeout (seconds)", { exact: true }).fill("bad");
    const runLimitsBtn = runLimits.getByRole("button", { name: "Run limits" });
    await runLimitsBtn.click();
    await expect(runLimitsBtn).toHaveAccessibleName(/^Run limits bad · 0 retries$/);
    const describedBy = await runLimitsBtn.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(await page.locator(`#${describedBy}`).textContent()).toBe("Section has validation errors");

    // 4. Send Email HtmlMessageEditor contrast in Light & Dark modes + {x} popover check.
    await page.locator('[data-id="email_1"]').click();
    const bodyEditor = inspector.locator('[contenteditable="true"]').first();
    await expect(bodyEditor).toBeVisible();

    const lightColors = await bodyEditor.evaluate((el) => {
      const s = getComputedStyle(el);
      return { color: s.color, bg: s.backgroundColor };
    });
    expect(contrastRatio(lightColors.color, lightColors.bg)).toBeGreaterThan(4.5);

    // Toggle Dark mode on <html>
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    const darkColors = await bodyEditor.evaluate((el) => {
      const s = getComputedStyle(el);
      return { color: s.color, bg: s.backgroundColor };
    });
    expect(darkColors.bg).not.toBe("rgb(255, 255, 255)");
    expect(contrastRatio(darkColors.color, darkColors.bg)).toBeGreaterThan(4.5);

    // Open {x} popover on Subject field, check width ~400px and sql_export sheets key.
    await inspector.locator('[data-field="subject"]').getByTestId("placeholder-picker-trigger").click();
    const popover = page.getByTestId("placeholder-picker-popover");
    await expect(popover).toBeVisible();
    const popBox = await popover.boundingBox();
    expect(popBox!.width).toBeGreaterThanOrEqual(380);
    expect(popBox!.width).toBeLessThanOrEqual(420);
    await expect(popover).toContainText("{{ yesterday_ds_nodash }}");
    await expect(popover).toContainText("{{ tomorrow_ds_nodash }}");
    await expect(popover).toContainText("sheets");
  } finally {
    await deleteTask(page, dagId);
  }
});
