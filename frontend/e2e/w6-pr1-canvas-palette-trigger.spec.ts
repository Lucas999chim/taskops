import { expect, test, type Locator, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function clickNodeWithJitter(page: Page, node: Locator, dx = 2, dy = 1) {
  const box = await node.boundingBox();
  expect(box, "node must have a bounding box").not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx, cy + dy, { steps: 2 });
  await page.mouse.up();
}

async function expectPaletteIconsCentered(palette: Locator, label: string) {
  const result = await palette.evaluate((root) => {
    const paletteRect = root.getBoundingClientRect();
    const paletteCenterX = paletteRect.left + paletteRect.width / 2;
    const issues: string[] = [];

    const expand = root.querySelector(".operator-palette__toggle--expand");
    if (expand instanceof HTMLElement) {
      const rect = expand.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const offset = Math.abs(centerX - paletteCenterX);
      if (rect.width === 0) issues.push("expand button has 0 width");
      if (offset > 2) issues.push(`expand button offset ${offset.toFixed(2)}px > 2px`);
      if (rect.left < paletteRect.left - 0.5 || rect.right > paletteRect.right + 0.5) {
        issues.push("expand button clipped horizontally");
      }
    } else {
      issues.push("expand button missing");
    }

    const icons = Array.from(root.querySelectorAll(".operator-palette__icon"));
    if (icons.length === 0) issues.push("no operator palette icons found");
    for (const icon of icons) {
      if (!(icon instanceof HTMLElement)) continue;
      const rect = icon.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const offset = Math.abs(centerX - paletteCenterX);
      if (offset > 2) {
        const testId = icon.closest("[data-testid]")?.getAttribute("data-testid") ?? "unknown";
        issues.push(`${testId} icon offset ${offset.toFixed(2)}px > 2px`);
      }
      if (rect.left < paletteRect.left - 0.5 || rect.right > paletteRect.right + 0.5) {
        const testId = icon.closest("[data-testid]")?.getAttribute("data-testid") ?? "unknown";
        issues.push(`${testId} icon clipped horizontally`);
      }
    }

    const texts = Array.from(root.querySelectorAll(".operator-palette__item-text"));
    for (const text of texts) {
      if (!(text instanceof HTMLElement)) continue;
      if (getComputedStyle(text).display !== "none") {
        issues.push("item-text still displayed when collapsed");
        break;
      }
    }

    return { width: paletteRect.width, issues };
  });

  expect(result.width, `${label} collapsed width`).toBeLessThanOrEqual(46);
  expect(result.issues, `${label} centering issues`).toEqual([]);
}

test("W6-PR1: Example 8 rapid node switching, TriggerTask wait deps, and OperatorPalette collapse alignment", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page);

  const dags = (await (await page.request.get("/api/dags")).json()) as Array<{
    id: number;
    name: string;
  }>;
  const example8 = dags.find((dag) => dag.name === "08 Custom Plugin Demo");
  const example12 = dags.find((dag) => dag.name === "12 Cross-Task Orchestration");
  expect(example8, "Example 8 must be seeded").toBeTruthy();
  expect(example12, "Example 12 must be seeded").toBeTruthy();

  // --- 1. Example 8 rapid alternating clicks (with 2px jitter and inspector focus) ---
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/tasks/${example8!.id}/design`);
  const echoNode = page.getByTestId("operator-node-echo");
  const reportNode = page.getByTestId("operator-node-report");
  const inspector = page.locator("#design-inspector");
  await expect(echoNode).toBeVisible({ timeout: 20_000 });
  await expect(reportNode).toBeVisible({ timeout: 20_000 });

  // Wait for initial fitView to settle before measuring node bounding boxes.
  await page.waitForTimeout(200);

  for (let round = 0; round < 5; round += 1) {
    // Click echo with a small pointer micro-movement.
    await clickNodeWithJitter(page, echoNode, 2, 1);
    await expect(inspector.locator(".inspector-header__id")).toHaveText("ID echo");
    await expect(echoNode).toHaveClass(/is-selected/);
    await expect(reportNode).not.toHaveClass(/is-selected/);

    // Focus a field inside PluginConfigForm before switching directly to report.
    const messageInput = inspector.locator('input[aria-label="Message"]');
    await expect(messageInput).toBeVisible();
    await messageInput.focus();

    await clickNodeWithJitter(page, reportNode, -2, 1);
    await expect(inspector.locator(".inspector-header__id")).toHaveText("ID report");
    await expect(reportNode).toHaveClass(/is-selected/);
    await expect(echoNode).not.toHaveClass(/is-selected/);

    // Focus the CodeMirror SourceEditor before switching directly back to echo.
    const codeEditor = inspector.locator(".cm-content");
    await expect(codeEditor).toBeVisible();
    await codeEditor.click();
  }

  // Verify focus on a number input in PluginConfigForm also lets the first click switch.
  await clickNodeWithJitter(page, echoNode, 0, 0);
  await expect(inspector.locator(".inspector-header__id")).toHaveText("ID echo");
  const countInput = inspector.locator('input[aria-label="Count"]');
  await countInput.focus();
  await clickNodeWithJitter(page, reportNode, 3, -2);
  await expect(inspector.locator(".inspector-header__id")).toHaveText("ID report");

  // --- 2. OperatorPalette collapse alignment & constant header height (light + dark) ---
  const palette = page.getByTestId("operator-palette");
  const header = palette.locator(".operator-palette__header");
  const collapseBtn = palette.locator(".operator-palette__toggle--collapse");
  const expandBtn = palette.locator(".operator-palette__toggle--expand");

  const expandedHeaderHeight = (await header.boundingBox())!.height;
  await collapseBtn.click();
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 999).toBeLessThanOrEqual(46);
  // Let CSS transitions finish completely.
  await page.waitForTimeout(250);
  const collapsedHeaderHeight = (await header.boundingBox())!.height;
  expect(Math.abs(collapsedHeaderHeight - expandedHeaderHeight)).toBeLessThanOrEqual(1);
  await expectPaletteIconsCentered(palette, "desktop light");

  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expectPaletteIconsCentered(palette, "desktop dark");

  await expandBtn.click();
  await expect.poll(async () => (await palette.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(190);
  await page.waitForTimeout(250);
  expect(Math.abs((await header.boundingBox())!.height - expandedHeaderHeight)).toBeLessThanOrEqual(1);

  // Check mobile collapsed rail alignment in dark theme, then switch back to desktop & light theme.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/tasks/${example8!.id}/design`);
  await expect(page.getByTestId("operator-node-echo")).toBeVisible({ timeout: 20_000 });
  await expectPaletteIconsCentered(page.getByTestId("operator-palette"), "mobile dark");

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  // --- 3. Example 12 TriggerTask wait_for_completion dependent fields ---
  await page.goto(`/tasks/${example12!.id}/design`);
  await expect(page.getByTestId("operator-node-trigger-child")).toBeVisible({ timeout: 20_000 });
  await clickNodeWithJitter(page, page.getByTestId("operator-node-trigger-child"), 1, 1);

  const waitSwitch = inspector.locator('[data-field="wait_for_completion"] [role="switch"]');
  await expect(waitSwitch).toHaveAttribute("aria-checked", "false");
  await expect(inspector.locator('[data-field="propagate_failure"]')).toHaveCount(0);
  await expect(inspector.locator('[data-field="poke_interval_seconds"]')).toHaveCount(0);
  await expect(inspector.getByTestId("trigger-fire-and-forget-note")).toBeVisible();

  // wait=false + on_conflict="wait" -> poke_interval_seconds visible, propagate_failure hidden.
  await inspector.locator('[data-field="on_conflict"] [role="combobox"]').click();
  await page.getByRole("option", { name: "Wait for a slot" }).click();
  await expect(inspector.locator('[data-field="poke_interval_seconds"]')).toBeVisible();
  await expect(inspector.locator('[data-field="propagate_failure"]')).toHaveCount(0);
  await expect(inspector.getByTestId("trigger-fire-and-forget-note")).toBeVisible();

  // wait=true -> both visible, fire-and-forget note hidden.
  await waitSwitch.click();
  await expect(waitSwitch).toHaveAttribute("aria-checked", "true");
  await expect(inspector.locator('[data-field="poke_interval_seconds"]')).toBeVisible();
  await expect(inspector.locator('[data-field="propagate_failure"]')).toBeVisible();
  await expect(inspector.getByTestId("trigger-fire-and-forget-note")).toHaveCount(0);
});
