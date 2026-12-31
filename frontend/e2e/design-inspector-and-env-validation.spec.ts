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
    data: { name, description: "Design inspector env validation verify" },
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

test("design inspector and environment validation in Light & Dark modes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);

  const taskName = `E2E design inspector ${Date.now()}`;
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

test("EnvVarsEditor duplicate keys and orphan rows block Save draft and Publish across nodes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);

  const dagId = await createTask(page, `E2E design inspector env guard ${Date.now()}`, {
    nodes: [
      {
        id: "start",
        operator: "start",
        display_name: "Start",
        pass_output_to_downstream: false,
        config: {},
        inputs: [],
        position: { x: 80, y: 120 },
      },
      {
        id: "py_1",
        operator: "python",
        display_name: "Python Step",
        pass_output_to_downstream: false,
        config: { mode: "inline", code: "print('hi')" },
        inputs: [],
        position: { x: 320, y: 120 },
      },
      {
        id: "bash_2",
        operator: "bash",
        display_name: "Other Step",
        pass_output_to_downstream: false,
        config: { command: "echo ok" },
        inputs: [],
        position: { x: 560, y: 120 },
      },
    ],
    edges: [
      { source: "start", target: "py_1" },
      { source: "py_1", target: "bash_2" },
    ],
    variables: [],
  });

  const draftPuts: unknown[] = [];
  const versionPosts: unknown[] = [];
  page.on("request", (req) => {
    if (req.method() === "PUT" && req.url().endsWith(`/api/dags/${dagId}/draft`)) {
      draftPuts.push(req.postDataJSON());
    }
    if (req.method() === "POST" && req.url().endsWith(`/api/dags/${dagId}/versions`)) {
      versionPosts.push(req.postDataJSON());
    }
  });

  try {
    await page.goto(`${BASE}/tasks/${dagId}/design`);
    await expect(page.getByTestId("design-canvas")).toBeVisible({ timeout: 20_000 });

    const inspector = page.locator("#design-inspector");
    await page.getByTestId("operator-node-py_1").click();
    await inspector.getByRole("tab", { name: "Advanced" }).click();
    const envBlock = inspector.locator("section.inspector-block").filter({ hasText: "Environment" });
    await envBlock.getByRole("button", { name: "Environment" }).click();

    // 1. Duplicate keys block Save draft & Publish version, even after switching nodes.
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment key 1").fill("DUP_KEY");
    await envBlock.getByLabel("Environment value 1").fill("v1");
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment key 2").fill("DUP_KEY");
    await envBlock.getByLabel("Environment value 2").fill("v2");
    await expect(envBlock.getByTestId("env-kv-row-0").getByRole("alert")).toContainText(
      'Duplicate key "DUP_KEY".',
    );
    await expect(inspector.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
      "data-tab-error",
      "true",
    );

    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: 'Python Step: Duplicate key "DUP_KEY".' }).first(),
    ).toBeVisible();
    await expect(envBlock.getByLabel("Environment key 1")).toBeFocused();
    expect(draftPuts).toHaveLength(0);

    await page.getByRole("button", { name: "Publish version" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(versionPosts).toHaveLength(0);

    // Switch to another node and confirm Save draft & Publish version are STILL blocked and refocus py_1.
    await page.getByTestId("operator-node-bash_2").click();
    await page.getByRole("button", { name: "Save draft" }).click();
    expect(draftPuts).toHaveLength(0);
    await expect(inspector).toContainText("ID py_1");
    await expect(inspector.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(envBlock).toHaveAttribute("data-expanded", "true");
    await expect(envBlock.getByLabel("Environment value 2")).toHaveValue("v2");

    await page.getByTestId("operator-node-bash_2").click();
    await page.getByRole("button", { name: "Publish version" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(versionPosts).toHaveLength(0);
    await expect(inspector).toContainText("ID py_1");
    await expect(inspector.getByRole("tab", { name: "Advanced" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(envBlock.getByLabel("Environment value 2")).toHaveValue("v2");

    // Removing the duplicate row unblocks Save draft and preserves the surviving row.
    await envBlock.getByTestId("env-kv-row-1").getByRole("button").click();
    await expect(envBlock.getByRole("alert")).toHaveCount(0);
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();
    expect(draftPuts).toHaveLength(1);
    const savedNodes = (
      draftPuts[0] as { definition: { nodes: Array<{ id: string; config: { env?: Record<string, string> } }> } }
    ).definition.nodes;
    expect(savedNodes.find((n) => n.id === "py_1")?.config.env).toEqual({ DUP_KEY: "v1" });

    // 2. Orphan empty-key row (""="keep-me") blocks Save draft & Publish version across nodes.
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment value 2").fill("keep-me");
    await expect(envBlock.getByTestId("env-kv-row-1").getByRole("alert")).toContainText(
      "Key is required.",
    );

    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Python Step: Key is required." }).first(),
    ).toBeVisible();
    await expect(envBlock.getByLabel("Environment key 2")).toBeFocused();
    expect(draftPuts).toHaveLength(1);

    await page.getByRole("button", { name: "Publish version" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(versionPosts).toHaveLength(0);

    await page.getByTestId("operator-node-bash_2").click();
    await page.getByRole("button", { name: "Save draft" }).click();
    expect(draftPuts).toHaveLength(1);
    await expect(inspector).toContainText("ID py_1");
    await expect(envBlock.getByLabel("Environment value 2")).toHaveValue("keep-me");

    // Removing the orphan row unblocks Save draft & Publish version (and a blank row ""="" stays harmless).
    await envBlock.getByTestId("env-kv-row-1").getByRole("button").click();
    await envBlock.getByTestId("env-kv-add").click();
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();
    expect(draftPuts).toHaveLength(2);

    await page.getByRole("button", { name: "Publish version" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await deleteTask(page, dagId);
  }
});
