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

async function deleteDagBestEffort(page: Page, id: number | null) {
  if (id === null) return;
  const response = await page.request.delete(`/api/dags/${id}`).catch(() => null);
  if (response && !response.ok() && response.status() !== 404) {
    console.warn(`Cleanup delete failed for DAG ${id}: ${response.status()}`);
  }
}

type ContrastSample = { color: string; background: string; ratio: number };

async function readInspectorContrast(page: Page): Promise<Record<string, ContrastSample>> {
  return page.locator("#design-inspector").evaluate((inspector) => {
    function parseColor(value: string): [number, number, number, number] {
      const parts = (value.match(/[\d.]+/g) ?? []).map(Number);
      if (parts.length < 3) return [0, 0, 0, 0];
      return [parts[0], parts[1], parts[2], parts[3] ?? 1];
    }
    function composite(
      top: [number, number, number, number],
      bottom: [number, number, number, number],
    ): [number, number, number, number] {
      const alpha = top[3] + bottom[3] * (1 - top[3]);
      if (alpha === 0) return [0, 0, 0, 0];
      return [
        (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / alpha,
        (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / alpha,
        (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / alpha,
        alpha,
      ];
    }
    function effectiveBackground(node: HTMLElement): [number, number, number, number] {
      const layers: [number, number, number, number][] = [];
      for (let current: HTMLElement | null = node; current; current = current.parentElement) {
        layers.push(parseColor(getComputedStyle(current).backgroundColor));
      }
      let result: [number, number, number, number] = [255, 255, 255, 1];
      for (let index = layers.length - 1; index >= 0; index -= 1) {
        result = composite(layers[index], result);
      }
      return result;
    }
    function luminance([r, g, b]: [number, number, number, number]): number {
      const channel = (raw: number) => {
        const value = raw / 255;
        return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    }
    function sample(selector: string): ContrastSample {
      const node = inspector.querySelector<HTMLElement>(selector);
      if (!node) throw new Error(`Missing contrast sample: ${selector}`);
      const style = getComputedStyle(node);
      const background = effectiveBackground(node);
      const text = composite(parseColor(style.color), background);
      const light = Math.max(luminance(text), luminance(background));
      const dark = Math.min(luminance(text), luminance(background));
      const css = (color: [number, number, number, number]) =>
        `rgba(${color.map((part, index) => (index === 3 ? part.toFixed(2) : Math.round(part))).join(", ")})`;
      return {
        color: style.color,
        background: css(background),
        ratio: (light + 0.05) / (dark + 0.05),
      };
    }
    return {
      heading: sample(".inspector-header__name"),
      fieldLabel: sample("label.inspector-label"),
      fieldInput: sample('input[aria-label="name"]'),
      tabLabel: sample('[role="tab"]'),
    };
  });
}

test("Example 12 inspector is readable in light and dark themes and v1 is read-only", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);

  const dags = (await (await page.request.get("/api/dags")).json()) as Array<{
    id: number;
    name: string;
  }>;
  const example12 = dags.find((dag) => dag.name === "12 Cross-Task Orchestration");
  expect(example12, "built-in cross-task example must be seeded").toBeTruthy();

  await page.goto(`/tasks/${example12!.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  const triggerNode = page.getByTestId("operator-node-trigger-child");
  await expect(triggerNode).toBeVisible({ timeout: 20_000 });
  const triggerType = triggerNode.locator(".operator-node__type");
  await expect(triggerType).toContainText("Trigger Task");
  await expect(triggerType).toContainText("· async");
  await expect(triggerType).not.toContainText("fire and forget");

  const inspector = page.locator("#design-inspector");
  const identityBlock = inspector.locator("section.inspector-block").filter({ hasText: "Identity" });
  const assertThemeReadable = async (themeLabel: string) => {
    await expect(identityBlock).toHaveAttribute("data-expanded", "true");
    await expect(inspector.getByTestId("trigger-structured-inputs")).toBeVisible();
    await expect(inspector.getByTestId("trigger-input-field-name")).toBeVisible();
    await expect(inspector.locator('input[aria-label="name"]')).toHaveValue(
      "{{ input.callee_name }}",
    );
    expect(
      await inspector.evaluate((element) => element.scrollWidth - element.clientWidth),
      `${themeLabel} inspector horizontal overflow`,
    ).toBeLessThanOrEqual(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
      `${themeLabel} page horizontal overflow`,
    ).toBeLessThanOrEqual(1);
    const contrast = await readInspectorContrast(page);
    expect(contrast.heading.ratio, `${themeLabel} heading contrast`).toBeGreaterThanOrEqual(3);
    expect(contrast.tabLabel.ratio, `${themeLabel} tab label contrast`).toBeGreaterThanOrEqual(4.5);
    expect(contrast.fieldLabel.ratio, `${themeLabel} field label contrast`).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast.fieldInput.ratio, `${themeLabel} input text contrast`).toBeGreaterThanOrEqual(
      3,
    );
    return contrast;
  };

  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await triggerNode.click();
  await expect(inspector.locator(".inspector-header__name")).toHaveText("Trigger Task");
  const lightContrast = await assertThemeReadable("Light");

  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  const darkContrast = await assertThemeReadable("Dark");
  expect(darkContrast.heading.color).not.toBe(lightContrast.heading.color);
  expect(darkContrast.heading.background).not.toBe(lightContrast.heading.background);
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  // Select published v1 (Read-only): banner, locked fields, palette and actions.
  const versionSelect = page.getByRole("combobox", { name: "Version", exact: true });
  await versionSelect.click();
  await expect(page.getByRole("option", { name: "v1 (Active)", exact: true })).toBeVisible();
  await page.getByRole("option", { name: "v1 (Active)", exact: true }).click();
  await expect(page.getByText("Viewing v1 (Read-only)", { exact: true })).toBeVisible();
  await expect(
    page.getByText("v1 is read-only. Use Back to Draft in the banner to edit.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(0);
  await triggerNode.click();
  await expect(inspector.locator(".inspector-header__name")).toHaveText("Trigger Task");
  await expect(inspector.locator(".inspector-fields").first()).toHaveAttribute("inert", "");
  await expect(inspector.getByRole("button", { name: "Delete node" })).toBeDisabled();
  await expect(page.getByTestId("operator-palette-item-bash")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Try run" })).toHaveCount(0);

  await page.getByRole("button", { name: "Back to Draft" }).click();
  await expect(page.getByText("Viewing v1 (Read-only)", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save draft" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish version" })).toBeVisible();
  await triggerNode.click();
  await expect(inspector.locator(".inspector-fields").first()).not.toHaveAttribute("inert", "");
  await expect(inspector.getByRole("button", { name: "Delete node" })).toBeEnabled();
  await expect(page.getByTestId("operator-palette-item-bash")).toBeEnabled();

  // Leave Design through the SPA so this test releases its design lease.
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
});

test("Select anti-truncation, collapsible sections, Env KV round-trip, and Example 12 node card", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);

  let targetDagId: number | null = null;
  let dagId: number | null = null;
  try {
    const targetCreated = await page.request.post("/api/dags", {
      data: { name: `E2E inspector readability target task ${Date.now()}`, concurrency: 1 },
    });
    expect(targetCreated.status()).toBe(201);
    targetDagId = (await targetCreated.json()).id as number;

    const created = await page.request.post("/api/dags", {
      data: { name: `E2E inspector readability UX ${Date.now()}`, concurrency: 1 },
    });
    expect(created.status()).toBe(201);
    dagId = (await created.json()).id as number;
    const draft = await page.request.put(`/api/dags/${dagId}/draft`, {
      data: {
        definition: {
          nodes: [
            {
              id: "start",
              display_name: "Start",
              operator: "start",
              config: {},
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 40, y: 160 },
            },
            {
              id: "trigger-child",
              display_name: "Trigger child task",
              operator: "trigger_task",
              config: {
                target_dag_id: String(targetDagId),
                wait_for_completion: false,
              },
              pass_output_to_downstream: true,
              inputs: [],
              position: { x: 300, y: 160 },
            },
            {
              id: "worker",
              display_name: "Worker bash",
              operator: "bash",
              config: {
                command: "echo ok",
              },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 600, y: 160 },
            },
          ],
          edges: [
            { source: "start", target: "trigger-child" },
            { source: "trigger-child", target: "worker" },
          ],
          variables: [],
        },
      },
    });
    expect(draft.status()).toBe(200);

    await page.goto(`/tasks/${dagId}/design`);
    await expect(page.locator(".react-flow__node")).toHaveCount(3);

    // AC 4: Trigger Task node card reads cleanly without "fire and for..." cutoff.
    const triggerNodeType = page
      .getByTestId("operator-node-trigger-child")
      .locator(".operator-node__type");
    await expect(triggerNodeType).toHaveText(`Trigger Task · Task ${targetDagId} · async`);
    await expect(triggerNodeType).not.toContainText("fire and forget");
    const triggerBox = await page.getByTestId("operator-node-trigger-child").boundingBox();
    expect(triggerBox?.width ?? 0).toBeLessThanOrEqual(265);

    // AC 1 + AC 3: Trigger rule lives inside Identity with a collapsed summary, and dropdown stays inside viewport with full text.
    await page.getByTestId("operator-node-worker").click();
    const inspector = page.locator("#design-inspector");
    const identityBlock = inspector
      .locator("section.inspector-block")
      .filter({ hasText: "Identity" });
    await expect(identityBlock).toHaveAttribute("data-expanded", "true");
    await identityBlock.getByRole("button", { name: "Identity" }).click();
    await expect(identityBlock).toHaveAttribute("data-expanded", "false");
    await expect(identityBlock.getByTestId("inspector-block-summary")).toContainText("Worker bash");
    await identityBlock.getByRole("button", { name: "Identity" }).click();
    await expect(identityBlock).toHaveAttribute("data-expanded", "true");

    const triggerSelect = inspector.getByRole("combobox", { name: "Trigger rule" });
    await triggerSelect.click();
    const listbox = page.getByRole("listbox");
    await expect(listbox).toBeVisible();
    const joinOption = page.getByRole("option", {
      name: "None failed, at least one succeeded (branch join)",
      exact: true,
    });
    await expect(joinOption).toBeVisible();
    await expect(joinOption).toHaveAttribute(
      "title",
      "None failed, at least one succeeded (branch join)",
    );
    const listboxBox = await listbox.boundingBox();
    expect(listboxBox).not.toBeNull();
    if (listboxBox) {
      expect(listboxBox.x).toBeGreaterThanOrEqual(8);
      expect(listboxBox.x + listboxBox.width).toBeLessThanOrEqual(1440 - 7);
    }
    await joinOption.click();
    await expect(triggerSelect).toHaveAttribute(
      "title",
      "None failed, at least one succeeded (branch join)",
    );

    // AC 2 + AC 3: Empty Environment starts collapsed, expands, supports KV add/edit/delete, and persists identical config.env JSON.
    await inspector.getByRole("tab", { name: "Advanced" }).click();
    const envBlock = inspector
      .locator("section.inspector-block")
      .filter({ hasText: "Environment" });
    await expect(envBlock).toHaveAttribute("data-expanded", "false");
    await envBlock.getByRole("button", { name: "Environment" }).click();
    await expect(envBlock).toHaveAttribute("data-expanded", "true");

    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment key 1").fill("API_MODE");
    await envBlock.getByLabel("Environment value 1").fill("sandbox");
    await envBlock.getByTestId("env-kv-add").click();
    await envBlock.getByLabel("Environment key 2").fill("SECRET_REF");
    await envBlock.getByLabel("Environment value 2").fill("{{ var.api_token }}");

    // Save draft and verify serialized config.env format via API.
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();
    const savedDraft = await (await page.request.get(`/api/dags/${dagId}/draft`)).json();
    const savedWorker = (
      savedDraft.definition.nodes as Array<{ id: string; config: { env?: Record<string, string> } }>
    ).find((item) => item.id === "worker");
    expect(savedWorker?.config.env).toEqual({
      API_MODE: "sandbox",
      SECRET_REF: "{{ var.api_token }}",
    });

    // Reload: Identity keeps non-default trigger rule and Environment auto-expands because it holds values.
    await page.reload();
    await expect(page.locator(".react-flow__node")).toHaveCount(3);
    await page.getByTestId("operator-node-worker").click();
    await expect(
      inspector.locator("section.inspector-block").filter({ hasText: "Identity" }),
    ).toHaveAttribute("data-expanded", "true");
    await expect(inspector.getByRole("combobox", { name: "Trigger rule" })).toHaveAttribute(
      "title",
      "None failed, at least one succeeded (branch join)",
    );
    await inspector.getByRole("tab", { name: "Advanced" }).click();
    const reloadedEnvBlock = inspector
      .locator("section.inspector-block")
      .filter({ hasText: "Environment" });
    await expect(reloadedEnvBlock).toHaveAttribute("data-expanded", "true");
    await expect(reloadedEnvBlock.getByLabel("Environment key 1")).toHaveValue("API_MODE");
    await expect(reloadedEnvBlock.getByLabel("Environment value 1")).toHaveValue("sandbox");
    await expect(reloadedEnvBlock.getByLabel("Environment key 2")).toHaveValue("SECRET_REF");
    await expect(reloadedEnvBlock.getByLabel("Environment value 2")).toHaveValue(
      "{{ var.api_token }}",
    );

    // Validation error dot + auto-expand on collapsed Run limits when Publish focuses timeout_seconds.
    const runLimitsBlock = inspector
      .locator("section.inspector-block")
      .filter({ hasText: "Run limits" });
    await runLimitsBlock.getByLabel("Timeout (seconds)", { exact: true }).fill("bad");
    await runLimitsBlock.getByRole("button", { name: "Run limits" }).click();
    await expect(runLimitsBlock).toHaveAttribute("data-expanded", "false");
    await expect(runLimitsBlock.getByTestId("inspector-block-error-dot")).toBeVisible();
    await page.getByRole("button", { name: "Publish version" }).click();
    await expect(runLimitsBlock).toHaveAttribute("data-expanded", "true");
    await expect(runLimitsBlock.getByLabel("Timeout (seconds)", { exact: true })).toBeFocused();
  } finally {
    await deleteDagBestEffort(page, dagId);
    await deleteDagBestEffort(page, targetDagId);
  }
});
