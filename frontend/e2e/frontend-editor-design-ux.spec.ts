import { expect, test, type APIResponse, type Locator, type Page } from "@playwright/test";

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

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

async function createDraftTask(page: Page, name: string, definition: unknown): Promise<number> {
  const created = await json(await page.request.post("/api/dags", { data: { name, concurrency: 1 } }));
  const dagId = created.id as number;
  await json(await page.request.put(`/api/dags/${dagId}/draft`, { data: { definition } }));
  return dagId;
}

async function deleteTask(page: Page, id: number) {
  await page.request.delete(`/api/dags/${id}`).catch(() => undefined);
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((next) => {
    window.localStorage.setItem("task-orchestrator-theme", next);
    document.documentElement.classList.toggle("dark", next === "dark");
    document.documentElement.dataset.theme = next;
    document.documentElement.style.colorScheme = next;
  }, theme);
  await page.waitForTimeout(80);
}

function parseColor(value: string): [number, number, number, number] {
  const rgba = value.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i);
  if (!rgba) throw new Error(`Unable to parse color: ${value}`);
  return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])];
}

function luminance([r, g, b]: [number, number, number]) {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(foreground: string, background: string) {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  const l1 = luminance([fg[0], fg[1], fg[2]]);
  const l2 = luminance([bg[0], bg[1], bg[2]]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function boxesOverlap(
  first: { x: number; y: number; width: number; height: number },
  second: { x: number; y: number; width: number; height: number },
) {
  return (
    first.x < second.x + second.width &&
    first.x + first.width > second.x &&
    first.y < second.y + second.height &&
    first.y + first.height > second.y
  );
}

async function pasteInto(locator: Locator, text: string) {
  await locator.evaluate((element, value) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: () => value },
    });
    element.dispatchEvent(event);
  }, text);
}

test("expanded editor scrim darkens both themes and placeholder scanning stops at a newline", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const dagId = await createDraftTask(page, `Editor scrim and escape ${Date.now()}`, {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node(
        "sql1",
        "sql_execute",
        { data_source: "warehouse", sql: "SELECT 1", fetch_mode: "none" },
        { x: 280, y: 120 },
        { display_name: "Query" },
      ),
    ],
    edges: [{ source: "start", target: "sql1" }],
    variables: [{ name: "modal_env", value: "prod" }],
  });

  try {
    await page.goto(`/tasks/${dagId}/design`);
    await page.getByTestId("operator-node-sql1").click();
    await page.getByRole("button", { name: "Save draft" }).click();
    const draftToast = page
      .locator('[data-toast-container] [role="status"]')
      .filter({ hasText: "Draft saved" });
    await expect(draftToast).toBeVisible();
    await page
      .locator('#design-inspector [data-field="sql"]')
      .getByRole("button", { name: "Expand" })
      .click();
    const dialog = page.locator('[data-source-editor-layer] [role="dialog"]');
    await expect(dialog).toBeVisible();
    const scrim = page.locator(".source-editor-scrim");

    // The expanded editor scrim must cover the still-visible "Draft saved" toast.
    await expect(draftToast).toBeVisible();
    const layering = await page.evaluate(() => {
      const layer = document.querySelector("[data-source-editor-layer]");
      const toastContainer = document.querySelector("[data-toast-container]");
      const toast = Array.from(
        document.querySelectorAll('[data-toast-container] [role="status"]'),
      ).find((element) => element.textContent?.includes("Draft saved"));
      if (!layer || !toastContainer || !toast) return null;
      const box = toast.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        layerZ: Number(getComputedStyle(layer).zIndex),
        toastZ: Number(getComputedStyle(toastContainer).zIndex),
        toastWidth: box.width,
        toastHeight: box.height,
        topInsideLayer: top !== null && (top === layer || layer.contains(top)),
        topInsideToast: top !== null && toastContainer.contains(top),
      };
    });
    expect(layering, "scrim and Draft saved toast layering").not.toBeNull();
    if (layering) {
      expect(layering.layerZ, "scrim z-index").toBeGreaterThan(layering.toastZ);
      expect(layering.toastWidth, "Draft saved toast width").toBeGreaterThan(0);
      expect(layering.toastHeight, "Draft saved toast height").toBeGreaterThan(0);
      expect(layering.topInsideToast, "Draft saved toast sits below the scrim").toBe(false);
      expect(layering.topInsideLayer, "topmost hit at the toast is the scrim layer").toBe(true);
    }

    const expectedAlpha = { light: 0.74, dark: 0.82 } as const;
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      const background = await scrim.evaluate((element) => getComputedStyle(element).backgroundColor);
      expect(parseColor(background)[3], `${theme} scrim alpha`).toBeCloseTo(expectedAlpha[theme], 5);
    }
    await setTheme(page, "light");

    const editor = dialog.locator(".cm-content");
    await editor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n-- {{ var.");
    const completions = dialog.locator(".cm-tooltip-autocomplete");
    await expect(completions).toBeVisible();
    await expect(completions).toContainText("modal_env");

    // First Escape closes the completion list while keeping the modal open.
    await page.keyboard.press("Escape");
    await expect(completions).toBeHidden();
    await expect(dialog).toBeVisible();

    // A newline after "{{ var." must end placeholder scanning: no stale popup
    // opens while typing on the following line, and Escape closes the modal.
    await page.keyboard.press("Enter");
    await page.keyboard.type("SELECT 1", { delay: 20 });
    await expect(completions).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-source-editor-layer]")).toBeHidden();
  } finally {
    await deleteTask(page, dagId);
  }
});

test("sql_execute turns XCom on when switching between Scalar and First row", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const dagId = await createDraftTask(page, `SQL publish result switch ${Date.now()}`, {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node(
        "sql1",
        "sql_execute",
        { data_source: "warehouse", sql: "SELECT 1", fetch_mode: "scalar" },
        { x: 280, y: 120 },
        { display_name: "Query" },
      ),
    ],
    edges: [{ source: "start", target: "sql1" }],
    variables: [],
  });

  try {
    await page.goto(`/tasks/${dagId}/design`);
    await page.getByTestId("operator-node-sql1").click();
    const inspector = page.locator("#design-inspector");
    const publish = inspector.locator('[data-field="fetch_mode"] [role="combobox"]');
    await expect(publish).toContainText("Scalar");
    await expect(inspector.getByTestId("sql-execute-xcom-hint")).toHaveCount(0);
    await expect(inspector.getByTestId("sql-execute-xcom-confirmed")).toBeVisible();

    await chooseSelect(publish, "first_row", { by: "value" });
    await expect(publish).toContainText("First row");
    await expect(inspector.getByTestId("sql-execute-xcom-confirmed")).toBeVisible();
    await expect(inspector.getByTestId("sql-execute-xcom-hint")).toHaveCount(0);

    await inspector.getByRole("tab", { name: "Advanced" }).click();
    await expect(
      inspector.getByRole("switch", { name: "Share output with downstream nodes (XCom)" }),
    ).toHaveCount(0);
  } finally {
    await deleteTask(page, dagId);
  }
});

test("environment editor keeps duplicate paste rows, one alert per row, and marks orphans unsaved", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const dagId = await createDraftTask(page, `Environment draft rows ${Date.now()}`, {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node("bash_dup", "bash", { command: "echo dup" }, { x: 280, y: 120 }, {
        display_name: "Duplicate step",
      }),
      node("bash_orphan", "bash", { command: "echo orphan" }, { x: 520, y: 120 }, {
        display_name: "Orphan step",
      }),
    ],
    edges: [
      { source: "start", target: "bash_dup" },
      { source: "bash_dup", target: "bash_orphan" },
    ],
    variables: [],
  });

  const draftPuts: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith(`/api/dags/${dagId}/draft`)) {
      draftPuts.push(request.postDataJSON());
    }
  });

  try {
    await page.goto(`/tasks/${dagId}/design`);
    const inspector = page.locator("#design-inspector");
    const openEnvironment = async () => {
      await inspector.getByRole("tab", { name: "Advanced" }).click();
      const block = inspector.locator("section.inspector-block").filter({ hasText: "Environment" });
      const button = block.getByRole("button", { name: "Environment" });
      if ((await block.getAttribute("data-expanded")) !== "true") await button.click();
      return block;
    };

    // Duplicate multi-line paste keeps both rows and shows exactly one alert per row.
    await page.getByTestId("operator-node-bash_dup").click();
    let envBlock = await openEnvironment();
    await envBlock.getByTestId("env-kv-add").click();
    await pasteInto(envBlock.getByLabel("Environment key 1"), "DUP=1\nDUP=2\n");
    await expect(inspector.locator('[data-testid^="env-kv-row-"]')).toHaveCount(2);
    await expect(envBlock.getByLabel("Environment value 1")).toHaveValue("1");
    await expect(envBlock.getByLabel("Environment value 2")).toHaveValue("2");
    const duplicateAlerts = await envBlock.getByRole("alert").allTextContents();
    expect(duplicateAlerts).toEqual(['Duplicate key "DUP".', 'Duplicate key "DUP".']);
    await expect(envBlock.getByLabel("Environment key 1")).toHaveAttribute("aria-invalid", "true");

    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: 'Duplicate step: Duplicate key "DUP".' }).first(),
    ).toBeVisible();
    expect(draftPuts).toHaveLength(0);

    // Reload to discard the unsaved duplicate edits, then verify a clean node
    // adding only an orphan row becomes dirty and still blocks save.
    await page.goto(`/tasks/${dagId}/design`);
    await page.getByTestId("operator-node-bash_orphan").click();
    envBlock = await openEnvironment();
    const unsaved = page.locator(".design-toolbar").getByText("Unsaved", { exact: true });
    await expect(unsaved).toHaveCount(0);
    await envBlock.getByTestId("env-kv-add").click();
    await expect(unsaved).toHaveCount(0);
    await envBlock.getByLabel("Environment value 1").fill("keep-me");
    await expect(unsaved).toBeVisible();
    await expect(envBlock.getByRole("alert")).toHaveCount(1);
    await expect(envBlock.getByRole("alert")).toHaveText("Key is required.");

    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Orphan step: Key is required." }).first(),
    ).toBeVisible();
    await expect(envBlock.getByLabel("Environment key 1")).toBeFocused();
    expect(draftPuts).toHaveLength(0);

    await envBlock.getByRole("button", { name: "Remove variable 1" }).click();
    await expect(envBlock.getByRole("alert")).toHaveCount(0);
    await expect(unsaved).toHaveCount(0);
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Draft saved" }).first()).toBeVisible();
    expect(draftPuts).toHaveLength(1);
  } finally {
    await deleteTask(page, dagId);
  }
});

test("narrow task workspace caps toasts at two and keeps the header reachable at 390x844", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const taskName = `Toast clearance ${Date.now()}`;
  const dagId = await createDraftTask(page, taskName, {
    nodes: [node("start", "start", {}, { x: 40, y: 120 })],
    edges: [],
    variables: [],
  });

  try {
    await page.goto(`/tasks/${dagId}`);
    await expect(page.getByRole("heading", { name: taskName })).toBeVisible();
    const heading = page.getByRole("heading", { name: taskName });
    const enabledControl = page.getByTestId("task-enabled-control");
    const accessButton = page.getByRole("button", { name: "Access", exact: true });
    const refreshButton = page.getByRole("button", { name: "Refresh", exact: true });
    const toggle = page.getByTestId("task-enabled-switch");
    const toastContainer = page.locator("[data-toast-container]");
    const confirmDisable = page.getByTestId("confirm-disable-task");
    let lightToastTone = "";

    async function triggerThreeToasts() {
      const statuses = toastContainer.locator('[role="status"]');
      const confirmDialog = page.getByRole("dialog");
      const overlay = page.locator('[data-slot="dialog-overlay"]');
      let expectedEnabled = (await toggle.getAttribute("aria-checked")) === "true";
      for (let triggered = 0; triggered < 3; triggered += 1) {
        await expect(overlay, "no dialog overlay before toggling").toHaveCount(0);
        const wasEnabled = expectedEnabled;
        expectedEnabled = !wasEnabled;
        await toggle.click();
        if (wasEnabled) {
          await expect(confirmDialog).toBeVisible();
          await expect(confirmDisable).toBeVisible();
          await confirmDisable.click();
          await expect(confirmDialog).toHaveCount(0);
          await expect(overlay, "dialog overlay clears after disabling").toHaveCount(0);
        }
        await expect(toggle).toHaveAttribute("aria-checked", String(expectedEnabled));
        await expect(toggle).toBeEnabled();
        await expect(overlay).toHaveCount(0);
        await expect(statuses).toHaveCount(Math.min(triggered + 1, 2));
        await expect(statuses.last()).toContainText(expectedEnabled ? "Task enabled" : "Task disabled");
      }
    }

    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await triggerThreeToasts();
      const statuses = toastContainer.locator('[role="status"]');
      await expect(statuses).toHaveCount(2);
      const stackBox = await toastContainer.boundingBox();
      expect(stackBox, `${theme}: toast stack box`).not.toBeNull();
      if (!stackBox) return;
      expect(stackBox.x).toBeGreaterThanOrEqual(0);
      expect(stackBox.x + stackBox.width).toBeLessThanOrEqual(391);
      expect(stackBox.y).toBeGreaterThanOrEqual(0);
      expect(stackBox.y + stackBox.height).toBeLessThanOrEqual(845);

      for (const [label, target] of [
        ["task heading", heading],
        ["Enabled control", enabledControl],
        ["Access button", accessButton],
        ["Refresh button", refreshButton],
      ] as const) {
        const box = await target.boundingBox();
        expect(box, `${theme}: ${label} box`).not.toBeNull();
        if (box) {
          expect(
            boxesOverlap(stackBox, box),
            `${theme}: toast stack must not overlap ${label}`,
          ).toBe(false);
        }
      }

      const first = statuses.first();
      const styles = await first.evaluate((element) => {
        const style = getComputedStyle(element);
        const toRgba = (value: string) => {
          const canvas = document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext("2d")!;
          context.fillStyle = value;
          context.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
          return `rgba(${r}, ${g}, ${b}, ${a / 255})`;
        };
        return {
          fontSize: style.fontSize,
          color: toRgba(style.color),
          backgroundColor: toRgba(style.backgroundColor),
          paddingTop: style.paddingTop,
          paddingLeft: style.paddingLeft,
        };
      });
      expect(styles.fontSize).toBe("12px");
      expect(styles.paddingTop).toBe("8px");
      expect(styles.paddingLeft).toBe("10px");
      expect(contrastRatio(styles.color, styles.backgroundColor)).toBeGreaterThanOrEqual(4.5);
      if (theme === "light") lightToastTone = `${styles.color}|${styles.backgroundColor}`;
      else expect(`${styles.color}|${styles.backgroundColor}`).not.toBe(lightToastTone);

      const containerStyle = await toastContainer.evaluate((element) => {
        const style = getComputedStyle(element);
        return { left: style.left, bottom: style.bottom };
      });
      expect(containerStyle.left).toBe("8px");
      expect(containerStyle.bottom).toBe("8px");

      const dismiss = toastContainer.getByRole("button", { name: "Dismiss" });
      while ((await dismiss.count()) > 0) await dismiss.first().click();
      await expect(statuses).toHaveCount(0);
    }
    await setTheme(page, "light");
  } finally {
    await deleteTask(page, dagId);
  }
});

test("design studio toolbar and canvas tools stay unclipped at 1024 with the explorer open", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  const dagId = await createDraftTask(page, `Narrow desktop design toolbar ${Date.now()}`, {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node("bash1", "bash", { command: "echo hi" }, { x: 320, y: 120 }, {
        display_name: "Bash",
      }),
    ],
    edges: [{ source: "start", target: "bash1" }],
    variables: [],
  });

  try {
    await page.goto(`/tasks/${dagId}?tab=design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);
    await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();
    const explorerBox = await page.locator('aside[aria-label="Task explorer"]').boundingBox();
    expect(explorerBox?.width).toBeGreaterThanOrEqual(200);

    const publish = page.getByRole("button", { name: "Publish version" });
    const save = page.getByRole("button", { name: "Save draft" });
    const version = page.getByRole("combobox", { name: "Version" });
    const canvas = page.locator(".design-canvas");
    const canvasToolbar = page.locator(".canvas-toolbar");

    async function expectToolbarLayout(theme: "light" | "dark") {
      await setTheme(page, theme);
      await expect(publish).toBeVisible();
      const publishBox = await publish.boundingBox();
      const saveBox = await save.boundingBox();
      const versionBox = await version.boundingBox();
      expect(publishBox, `${theme}: publish box`).not.toBeNull();
      expect(saveBox, `${theme}: save box`).not.toBeNull();
      expect(versionBox, `${theme}: version box`).not.toBeNull();
      if (!publishBox || !saveBox || !versionBox) return;
      expect(Math.abs(publishBox.y - saveBox.y), `${theme}: publish shares the row`).toBeLessThanOrEqual(1);
      expect(Math.abs(saveBox.y - versionBox.y), `${theme}: toolbar is one row`).toBeLessThanOrEqual(1);
      expect(publishBox.height, `${theme}: publish label does not wrap`).toBeLessThanOrEqual(40);
      const publishStyle = await publish.evaluate((element) => getComputedStyle(element).whiteSpace);
      expect(publishStyle).toBe("nowrap");

      const canvasBox = await canvas.boundingBox();
      const toolbarBox = await canvasToolbar.boundingBox();
      expect(canvasBox, `${theme}: canvas box`).not.toBeNull();
      expect(toolbarBox, `${theme}: canvas toolbar box`).not.toBeNull();
      if (!canvasBox || !toolbarBox) return;
      expect(toolbarBox.x, `${theme}: canvas toolbar left edge`).toBeGreaterThanOrEqual(canvasBox.x - 0.5);
      expect(toolbarBox.x + toolbarBox.width, `${theme}: canvas toolbar right edge`).toBeLessThanOrEqual(
        canvasBox.x + canvasBox.width + 0.5,
      );
      for (const label of ["Zoom out", "Fit view", "Auto-layout", "Undo", "Redo"]) {
        const tool = page.getByRole("button", { name: label, exact: true });
        await expect(tool).toBeVisible();
        const box = await tool.boundingBox();
        expect(box, `${theme}: ${label} box`).not.toBeNull();
        if (!box) continue;
        expect(box.x, `${theme}: ${label} left edge`).toBeGreaterThanOrEqual(canvasBox.x);
        expect(box.x + box.width, `${theme}: ${label} right edge`).toBeLessThanOrEqual(
          canvasBox.x + canvasBox.width,
        );
      }
      const metrics = await canvas.locator(".canvas-toolbar-dock").evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
      expect(metrics.scrollWidth, `${theme}: dock has no horizontal overflow`).toBeLessThanOrEqual(
        metrics.clientWidth,
      );
    }

    await expectToolbarLayout("light");
    await expectToolbarLayout("dark");
    await setTheme(page, "light");

    // Even with the Unsaved badge visible the toolbar keeps Publish on one row.
    await page.getByTestId("operator-node-bash1").click();
    const inspector = page.locator("#design-inspector");
    await inspector.getByRole("tab", { name: "Advanced" }).click();
    const envBlock = inspector.locator("section.inspector-block").filter({ hasText: "Environment" });
    await envBlock.getByRole("button", { name: "Environment" }).click();
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment value 1").fill("keep-me");
    await expect(page.locator(".design-toolbar").getByText("Unsaved", { exact: true })).toBeVisible();
    await expectToolbarLayout("light");

    // 1440x900 keeps the expanded operator palette and docked inspector.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(async () => (await page.getByTestId("operator-palette").boundingBox())?.width).toBe(196);
    await expect(page.locator("#design-inspector")).toBeVisible();
    const wideInspector = await page.locator("#design-inspector").boundingBox();
    expect(wideInspector?.width).toBe(360);
    await expectToolbarLayout("light");
  } finally {
    await deleteTask(page, dagId);
  }
});

test("sql_export guide example has no horizontal scroll and copies valid JSON", async ({ page }) => {
  test.setTimeout(120_000);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const dagId = await createDraftTask(page, `sql_export guide drawer ${Date.now()}`, {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node(
        "export1",
        "sql_export",
        { data_source: "warehouse", format: "csv", sql: "SELECT 1" },
        { x: 280, y: 120 },
        { display_name: "Export CSV" },
      ),
    ],
    edges: [{ source: "start", target: "export1" }],
    variables: [],
  });

  try {
    await page.goto(`/tasks/${dagId}/design`);
    await page.getByTestId("operator-node-export1").click();
    await page.getByRole("button", { name: "? Guide", exact: true }).click();
    const drawer = page.getByTestId("operator-guide-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("Quick example");
    const example = drawer.getByTestId("guide-example").first();
    await expect(example).toBeVisible();

    async function expectNoHorizontalScroll(theme: "light" | "dark", label: string) {
      await setTheme(page, theme);
      const metrics = await example.locator("pre").evaluate((element) => {
        const pre = element as HTMLElement;
        return {
          scrollWidth: pre.scrollWidth,
          clientWidth: pre.clientWidth,
        };
      });
      expect(metrics.clientWidth, `${label}: pre client width`).toBeGreaterThan(0);
      expect(metrics.scrollWidth, `${label}: pre scroll width`).toBeLessThanOrEqual(
        metrics.clientWidth + 1,
      );
    }

    await expectNoHorizontalScroll("light", "1280 light");
    await expectNoHorizontalScroll("dark", "1280 dark");
    await setTheme(page, "light");

    await example.getByTestId("guide-copy-button").click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const parsed = JSON.parse(copied) as Record<string, string>;
    expect(parsed.data_source).toBe("warehouse");
    expect(parsed.sql).toContain("{{ ds }}");

    // The full-width phone drawer also avoids horizontal scrolling.
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalScroll("light", "390 light");
    await expectNoHorizontalScroll("dark", "390 dark");
    await setTheme(page, "light");
  } finally {
    await deleteTask(page, dagId);
  }
});

test("version diff status badges render in sentence case", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const v1 = {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node("write", "bash", { command: "echo old" }, { x: 300, y: 120 }, {
        display_name: "Write rows",
      }),
      node("legacy", "timedelta", { seconds: 5 }, { x: 300, y: 280 }, {
        display_name: "Legacy wait",
      }),
    ],
    edges: [{ source: "start", target: "write" }],
    variables: [],
  };
  const v2 = {
    nodes: [
      node("start", "start", {}, { x: 40, y: 120 }),
      node("write", "bash", { command: "echo new" }, { x: 300, y: 120 }, {
        display_name: "Write rows",
      }),
      node("notify", "bash", { command: "echo notify" }, { x: 560, y: 120 }, {
        display_name: "Notify",
      }),
    ],
    edges: [{ source: "start", target: "write" }],
    variables: [],
  };
  const created = await json(await page.request.post("/api/dags", { data: { name: `Version diff badges ${Date.now()}`, concurrency: 1 } }));
  const dagId = created.id as number;
  await json(await page.request.post(`/api/dags/${dagId}/versions`, { data: { definition: v1 } }));
  await json(await page.request.post(`/api/dags/${dagId}/versions`, { data: { definition: v2, set_active: true } }));

  try {
    await page.goto(`/tasks/${dagId}?tab=history`);
    await page.getByTestId("compare-versions-button").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Compare versions" })).toBeVisible();

    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      for (const [testId, label] of [
        ["diff-node-write", "Modified"],
        ["diff-node-notify", "Added"],
        ["diff-node-legacy", "Removed"],
      ] as const) {
        const badge = dialog.getByTestId(testId).locator("span.rounded-full").first();
        await expect(badge).toHaveText(label);
        const style = await badge.evaluate((element) => {
          const computed = getComputedStyle(element);
          return { textTransform: computed.textTransform, className: element.className };
        });
        expect(style.textTransform, `${theme} ${label} transform`).toBe("none");
        expect(style.className, `${theme} ${label} class`).not.toContain("uppercase");
      }
    }
    await setTheme(page, "light");
  } finally {
    await deleteTask(page, dagId);
  }
});
