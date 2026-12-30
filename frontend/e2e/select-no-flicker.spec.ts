import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

function definition(inputs = false) {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        inputs: inputs
          ? [
              { name: "flag", type: "boolean", required: false, sensitive: false },
              { name: "label", type: "string", required: false, sensitive: false },
            ]
          : [],
        position: { x: 40, y: 120 },
      },
      {
        id: "job",
        display_name: "Job",
        operator: "bash",
        config: { command: "true" },
        inputs: [],
        position: { x: 300, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "job" }],
  };
}

async function seedRunsTask(page: Page, withInputs = false) {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const task = await json(
    await page.request.post("/api/dags", { data: { name: `E2E select runs ${suffix}` } }),
  );
  await json(
    await page.request.post(`/api/dags/${task.id}/versions`, {
      data: { definition: definition(withInputs) },
    }),
  );
  const run = await json(
    await page.request.post(`/api/dags/${task.id}/trigger`, { data: {} }),
  );
  await expect
    .poll(
      async () => (await (await page.request.get(`/api/runs/${run.id}`)).json()).status,
      { timeout: 40_000 },
    )
    .toBe("success");
  return { task, run, suffix };
}

test("chooseSelect prefers data-value over a colliding option label", async ({ page }) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div role="listbox">
      <button role="option" data-value="other" type="button">target</button>
      <button role="option" data-value="target" type="button">Value match</button>
      <button role="option" data-value="label-only" type="button">Label only</button>
    </div>
    <p id="result"></p>
    <script>
      for (const option of document.querySelectorAll('[role="option"]')) {
        option.addEventListener('click', () => {
          document.getElementById('result').textContent = option.dataset.value;
        });
      }
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "target");
  await expect(page.locator("#result")).toHaveText("target");

  await chooseSelect(page.locator("#trigger"), "Label only");
  await expect(page.locator("#result")).toHaveText("label-only");
});

test("chooseSelect waits for asynchronously loaded options and still prefers data-value", async ({
  page,
}) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div id="menu" role="listbox"></div>
    <p id="result"></p>
    <script>
      document.getElementById('trigger').addEventListener('click', () => {
        if (document.querySelector('[role="option"]')) return;
        window.setTimeout(() => {
          const list = document.getElementById('menu');
          const rows = [
            { value: 'other', label: 'target' },
            { value: 'target', label: 'Value match' },
            { value: 'label-only', label: 'Label only' },
          ];
          for (const row of rows) {
            const option = document.createElement('button');
            option.type = 'button';
            option.setAttribute('role', 'option');
            option.dataset.value = row.value;
            option.textContent = row.label;
            option.addEventListener('click', () => {
              document.getElementById('result').textContent = option.dataset.value;
            });
            list.appendChild(option);
          }
        }, 600);
      });
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "target");
  await expect(page.locator("#result")).toHaveText("target");

  await chooseSelect(page.locator("#trigger"), "Label only");
  await expect(page.locator("#result")).toHaveText("label-only");
});

test("chooseSelect waits for a delayed value-only option", async ({ page }) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div id="menu" role="listbox"></div>
    <p id="result"></p>
    <script>
      document.getElementById('trigger').addEventListener('click', () => {
        if (document.querySelector('[role="option"]')) return;
        window.setTimeout(() => {
          const option = document.createElement('button');
          option.type = 'button';
          option.setAttribute('role', 'option');
          option.dataset.value = 'async-42';
          option.textContent = 'Delayed task';
          option.addEventListener('click', () => {
            document.getElementById('result').textContent = option.dataset.value;
          });
          document.getElementById('menu').appendChild(option);
        }, 600);
      });
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "async-42");
  await expect(page.locator("#result")).toHaveText("async-42");
});

test("chooseSelect by value waits through staged colliding options", async ({ page }) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div id="menu" role="listbox"></div>
    <p id="result"></p>
    <script>
      document.getElementById('trigger').addEventListener('click', () => {
        if (document.querySelector('[role="option"]')) return;
        const add = (value, label) => {
          const option = document.createElement('button');
          option.type = 'button';
          option.setAttribute('role', 'option');
          option.dataset.value = value;
          option.textContent = label;
          option.addEventListener('click', () => {
            document.getElementById('result').textContent = option.dataset.value;
          });
          document.getElementById('menu').appendChild(option);
        };
        window.setTimeout(() => add('other', 'target'), 40);
        window.setTimeout(() => add('target', 'Value match'), 650);
      });
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "target", { by: "value" });
  await expect(page.locator("#result")).toHaveText("target");
});

test("chooseSelect auto waits for a staged colliding value option", async ({ page }) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div id="menu" role="listbox"></div>
    <p id="result"></p>
    <script>
      document.getElementById('trigger').addEventListener('click', () => {
        if (document.querySelector('[role="option"]')) return;
        const add = (value, label) => {
          const option = document.createElement('button');
          option.type = 'button';
          option.setAttribute('role', 'option');
          option.dataset.value = value;
          option.textContent = label;
          option.addEventListener('click', () => {
            document.getElementById('result').textContent = option.dataset.value;
          });
          document.getElementById('menu').appendChild(option);
        };
        window.setTimeout(() => add('other', 'target'), 40);
        window.setTimeout(() => add('target', 'Value match'), 180);
      });
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "target");
  await expect(page.locator("#result")).toHaveText("target");
});

test("chooseSelect auto extends the grace window while a staged menu is busy", async ({
  page,
}) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div id="menu" role="listbox" aria-busy="true"></div>
    <p id="result"></p>
    <script>
      document.getElementById('trigger').addEventListener('click', () => {
        if (document.querySelector('[role="option"]')) return;
        const menu = document.getElementById('menu');
        const add = (value, label) => {
          const option = document.createElement('button');
          option.type = 'button';
          option.setAttribute('role', 'option');
          option.dataset.value = value;
          option.textContent = label;
          option.addEventListener('click', () => {
            document.getElementById('result').textContent = option.dataset.value;
          });
          menu.appendChild(option);
        };
        window.setTimeout(() => add('other', 'target'), 40);
        window.setTimeout(() => {
          add('target', 'Value match');
          menu.setAttribute('aria-busy', 'false');
        }, 650);
      });
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "target");
  await expect(page.locator("#result")).toHaveText("target");
});

test("chooseSelect by label clicks the exact visible label even when a value collides", async ({
  page,
}) => {
  await page.goto("/login");
  await page.setContent(`
    <button id="trigger" type="button">Open</button>
    <div role="listbox">
      <button role="option" data-value="other" type="button">target</button>
      <button role="option" data-value="target" type="button">Value match</button>
    </div>
    <p id="result"></p>
    <script>
      for (const option of document.querySelectorAll('[role="option"]')) {
        option.addEventListener('click', () => {
          document.getElementById('result').textContent = option.dataset.value;
        });
      }
    </script>
  `);

  await chooseSelect(page.locator("#trigger"), "target", { by: "label" });
  await expect(page.locator("#result")).toHaveText("other");
});

test("all selects are custom popovers with no fake Select option", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { task } = await seedRunsTask(page, true);

  await page.goto("/runs");
  await expect(page.locator("select")).toHaveCount(0);
  const status = page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Status filter");
  await status.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await expect(page.getByRole("option", { name: "Select", exact: true })).toHaveCount(0);
  await page.locator('[role="option"][data-value="failed"]').click();
  await expect(status).toContainText("Failed");

  const taskFilter = page.getByRole("tabpanel", { name: "Task Runs" }).getByLabel("Task filter");
  await taskFilter.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.locator(`[role="option"][data-value="${task.id}"]`).click();
  await expect(taskFilter).toContainText("E2E select runs");

  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("button", { name: "Run task" }).click();
  const flag = page.locator("label").filter({ hasText: "flag" }).getByRole("combobox");
  await flag.click();
  await page.getByRole("option", { name: "true", exact: true }).click();
  await expect(page.getByLabel("Clear selection")).toBeVisible();
  await page.getByLabel("Clear selection").click();
  await expect(page.getByLabel("Clear selection")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
});

test("run tables keep their top and rows while loading", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { task } = await seedRunsTask(page);

  await page.goto(`/runs?tab=task-runs&dag_id=${task.id}`);
  const panel = page.getByRole("tabpanel", { name: "Task Runs" });
  await expect(panel.getByRole("row").filter({ hasText: `E2E select runs` }).first()).toBeVisible({
    timeout: 20_000,
  });
  const table = panel.locator("table").first();
  const before = await table.boundingBox();
  expect(before).not.toBeNull();
  await panel.getByRole("button", { name: "Refresh" }).click();
  const during = await table.boundingBox();
  expect(during?.y).toBe(before?.y);
  await expect(panel.getByRole("row").filter({ hasText: `E2E select runs` }).first()).toBeVisible();

  // Task Runs: applying a status filter must not move the table.
  const taskStatus = panel.getByLabel("Status filter");
  await taskStatus.click();
  await page.locator('[role="option"][data-value="failed"]').click();
  const taskFiltered = await table.boundingBox();
  expect(taskFiltered?.y).toBe(before?.y);

  await page.goto(`/runs?tab=node-runs&dag_id=${task.id}`);
  const nodePanel = page.getByRole("tabpanel", { name: "Node Runs" });
  await expect(nodePanel.getByRole("row").first()).toBeVisible({ timeout: 20_000 });
  const nodeTable = nodePanel.locator("table").first();
  const nodeBefore = await nodeTable.boundingBox();
  await nodePanel.getByRole("button", { name: "Refresh" }).click();
  const nodeDuring = await nodeTable.boundingBox();
  expect(nodeDuring?.y).toBe(nodeBefore?.y);

  // First filter adds Reset; it must already occupy the same width.
  const nodeStatus = nodePanel.getByLabel("Status filter");
  await nodeStatus.click();
  await page.locator('[role="option"][data-value="failed"]').click();
  const nodeFiltered = await nodeTable.boundingBox();
  expect(nodeFiltered?.y).toBe(nodeBefore?.y);

  // Changing another filter also keeps the toolbar height fixed.
  await nodePanel
    .getByRole("group", { name: "Time range" })
    .getByRole("button", { name: "24h" })
    .click();
  const nodeRange = await nodeTable.boundingBox();
  expect(nodeRange?.y).toBe(nodeBefore?.y);
  expect(await nodePanel.getByRole("row").count()).toBeGreaterThan(0);
});

async function enableSchedule(page: Page) {
  const scheduleSwitch = page.getByRole("switch", { name: "Schedule enabled" });
  const timezone = page.getByRole("combobox", { name: "Timezone" });
  // The settings dialog loads the schedule asynchronously after the tab
  // mounts. Wait for the load to land before toggling: a response arriving
  // after the click resets the switch to off and disables the timezone input.
  await expect(
    page.getByText("This schedule is off. Turn it on to run the task automatically."),
  ).toBeVisible();
  await scheduleSwitch.click();
  await expect(scheduleSwitch).toBeChecked();
  await expect(timezone).toBeEditable();
  return timezone;
}

test("Escape closes only the Select inside a dialog", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);

  await page.goto("/tasks");
  await page.getByTestId("explorer-new-menu-trigger").click();
  await page.getByRole("menuitem", { name: /New task/ }).click();
  const createDialog = page.getByRole("dialog");
  await expect(createDialog).toHaveCount(1);
  await page.getByLabel("Task folder").click();
  await expect(page.getByRole("listbox")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const { task } = await seedRunsTask(page, true);
  await page.goto(`/tasks/${task.id}?tab=design`);
  await page.getByRole("button", { name: "Task settings" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.getByRole("tab", { name: "Schedule" }).click();
  const timezone = await enableSchedule(page);
  await timezone.click();
  await expect(page.getByRole("listbox")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("node runs faceted filter bar fits 1280 and 1440 without horizontal overflow", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { task } = await seedRunsTask(page);

  for (const size of [
    { width: 1280, height: 800 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(size);
    await page.goto(`/runs?tab=node-runs&dag_id=${task.id}`);
    const panel = page.getByRole("tabpanel", { name: "Node Runs" });
    const bar = panel.getByTestId("filter-bar");
    await expect(bar).toBeVisible();
    const initial = await bar.boundingBox();
    expect(initial?.height ?? 999).toBeLessThanOrEqual(120);
    expect(initial?.width ?? 9999).toBeLessThanOrEqual(size.width);
    const initialOverflow = await bar.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(initialOverflow).toBeLessThanOrEqual(1);

    for (const name of ["Task filter", "Operator filter", "Status filter", "Trigger filter"]) {
      await expect(panel.getByRole("combobox", { name })).toBeVisible();
    }

    await page.evaluate(() => document.fonts.ready);
    const placeholder = await panel.getByLabel("Node filter").evaluate((element) => {
      const input = element as HTMLInputElement;
      const style = getComputedStyle(input);
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      if (!context) return { text: 0, room: 0 };
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return {
        text: context.measureText(input.placeholder).width,
        room: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      };
    });
    expect(placeholder.text).toBeLessThanOrEqual(placeholder.room);

    const table = panel.locator("table").first();
    await expect(table).toBeVisible();
    const before = await table.boundingBox();
    expect(before, "table box before filtering").not.toBeNull();
    await panel.getByLabel("Status filter").click();
    await page.locator('[role="option"][data-value="failed"]').click();
    await page.keyboard.press("Escape");
    await expect(panel.getByTestId("active-filter-chips")).toContainText("Status: Failed");
    const filtered = await bar.boundingBox();
    expect(filtered?.height ?? 999).toBeLessThanOrEqual(120);
    expect(filtered?.width ?? 9999).toBeLessThanOrEqual(size.width);
    const overflow = await bar.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    const filteredTable = await table.boundingBox();
    expect(filteredTable, "table box after status filter").not.toBeNull();
    expect(filteredTable!.y).toBe(before!.y);
    expect(filteredTable!.height).toBeGreaterThan(0);
    expect(filteredTable!.height).toBeLessThanOrEqual(size.height);

    await panel
      .getByRole("group", { name: "Time range" })
      .getByRole("button", { name: "24h" })
      .click();
    await expect(panel.getByTestId("active-filter-chips")).toContainText("Status: Failed");
    const rangeBar = await bar.boundingBox();
    expect(rangeBar?.height ?? 999).toBeLessThanOrEqual(120);
    const rangeTable = await table.boundingBox();
    expect(rangeTable, "table box after time range change").not.toBeNull();
    expect(rangeTable!.y).toBe(before!.y);
    expect(rangeTable!.height).toBeGreaterThan(0);
    expect(rangeTable!.height).toBeLessThanOrEqual(size.height);
  }
});
