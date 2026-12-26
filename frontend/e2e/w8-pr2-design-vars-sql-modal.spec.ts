import { expect, test, type APIRequestContext, type APIResponse, type Page } from "@playwright/test";
import path from "node:path";
import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const SHOT_DIR = process.env.W8_PR2_SHOT_DIR ?? "";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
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

async function assertElementContrast(
  page: Page,
  selector: string,
  minRatio: number,
  label: string,
) {
  const result = await page.evaluate(
    ({ sel, isDarkFallback }) => {
      function parseRgba(input: string): [number, number, number, number] {
        const match = input.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i);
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
      const opacity = Number(style.opacity || "1");
      const effFg: [number, number, number] =
        opacity < 1 ? blend([fg[0], fg[1], fg[2], opacity], bg) : fg;
      const l1 = Math.max(lum(effFg), lum(bg));
      const l2 = Math.min(lum(effFg), lum(bg));
      return {
        found: true as const,
        ratio: Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2)),
        fg: style.color,
        bg: `rgb(${Math.round(bg[0])}, ${Math.round(bg[1])}, ${Math.round(bg[2])})`,
        opacity: style.opacity,
        text: (el.textContent ?? "").trim().slice(0, 60),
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
      `${label}: contrast ${result.ratio}:1 < ${minRatio}:1 (fg=${result.fg}, bg=${result.bg}, opacity=${result.opacity}, text="${result.text}")`,
    ).toBeGreaterThanOrEqual(minRatio);
  }
}

async function assertAutocompleteContrast(page: Page, scopePrefix: string, theme: "light" | "dark") {
  await assertElementContrast(
    page,
    `${scopePrefix} .cm-tooltip-autocomplete > ul > completion-section`,
    4.5,
    `${theme} autocomplete section header`,
  );
  await assertElementContrast(
    page,
    `${scopePrefix} .cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionLabel`,
    4.5,
    `${theme} autocomplete selected label`,
  );
  await assertElementContrast(
    page,
    `${scopePrefix} .cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail`,
    4.5,
    `${theme} autocomplete selected detail`,
  );
  await assertElementContrast(
    page,
    `${scopePrefix} .cm-tooltip-autocomplete > ul > li:not([aria-selected]) .cm-completionLabel`,
    4.5,
    `${theme} autocomplete unselected label`,
  );
  await assertElementContrast(
    page,
    `${scopePrefix} .cm-tooltip-autocomplete > ul > li:not([aria-selected]) .cm-completionDetail`,
    4.5,
    `${theme} autocomplete unselected detail`,
  );
}

async function maybeShot(page: Page, filename: string) {
  if (!SHOT_DIR) return;
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
}

async function cleanupById(request: APIRequestContext, url: string) {
  try {
    await request.delete(url);
  } catch {
    // Best effort cleanup for synthetic test fixtures.
  }
}

test("Design shows scoped Global + own Team variables to an Editor, hides other team vars & secret values, differs SQL vs Python snippets, and autocompletes", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const suffix = `${Date.now()}`;
  const editorUser = `w8ed_${suffix}`;
  const editorPass = `Pass-${suffix}!`;
  const teamAName = `W8TeamA_${suffix}`;
  const teamBName = `W8TeamB_${suffix}`;
  const globalKey = `W8_GLOBAL_${suffix}`;
  const teamAKey = `W8_TEAMA_${suffix}`;
  const teamASecretKey = `W8_SECRET_${suffix}`;
  const teamBKey = `W8_TEAMB_${suffix}`;
  const secretValue = `top-secret-${suffix}-never-leak`;
  const taskVarKey = `W8_TASK_${suffix}`;

  await signIn(page);

  const createdVarIds: number[] = [];
  let teamAId: number | null = null;
  let teamBId: number | null = null;
  let folderId: number | null = null;
  let dagId: number | null = null;

  try {
    const teamA = await json<{ id: number }>(
      await page.request.post("/api/teams", { data: { name: teamAName } }),
    );
    teamAId = teamA.id;
    const teamB = await json<{ id: number }>(
      await page.request.post("/api/teams", { data: { name: teamBName } }),
    );
    teamBId = teamB.id;

    const folder = await json<{ id: number }>(
      await page.request.post("/api/folders", {
        data: { name: `W8VarsFolder_${suffix}` },
      }),
    );
    folderId = folder.id;

    await json(
      await page.request.post("/api/local-users", {
        data: {
          username: editorUser,
          password: editorPass,
          is_global_admin: false,
        },
      }),
    );

    const roles = await json<Array<{ id: number; name: string }>>(
      await page.request.get("/api/roles"),
    );
    const editorRole = roles.find((row) => row.name === "Editor");
    expect(editorRole).toBeTruthy();

    const aclResp = await page.request.put(`/api/folders/${folderId}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: editorUser,
            role_id: editorRole!.id,
            effect: "allow",
          },
        ],
      },
    });
    expect(aclResp.ok(), await aclResp.text()).toBeTruthy();

    const memberResp = await page.request.post(`/api/teams/${teamAId}/members`, {
      data: { username: editorUser },
    });
    expect(memberResp.ok(), await memberResp.text()).toBeTruthy();

    const dag = await json<{ id: number }>(
      await page.request.post("/api/dags", {
        data: { name: `W8 Scoped Vars ${suffix}`, concurrency: 1, folder_id: folderId },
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
              inputs: [],
              position: { x: 40, y: 120 },
            },
            {
              id: "sql1",
              display_name: "Query step",
              operator: "sql_execute",
              config: { data_source: "", sql: "SELECT 1", fetch_mode: "none" },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 280, y: 60 },
            },
            {
              id: "py1",
              display_name: "Python step",
              operator: "python",
              config: { mode: "inline", code: "print(1)" },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 280, y: 220 },
            },
            {
              id: "empty1",
              display_name: "Done",
              operator: "empty",
              config: {},
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 520, y: 120 },
            },
          ],
          edges: [
            { source: "start", target: "sql1" },
            { source: "start", target: "py1" },
            { source: "sql1", target: "empty1" },
          ],
          variables: [{ name: taskVarKey, value: "task-val" }],
        },
      },
    });
    expect(draftResp.status()).toBe(200);

    for (const payload of [
      { key: globalKey, value: "global-val", is_secret: false, description: "Global item", team_id: null },
      { key: teamAKey, value: "teama-val", is_secret: false, description: "Team A item", team_id: teamAId },
      { key: teamASecretKey, value: secretValue, is_secret: true, description: "Team A secret", team_id: teamAId },
      { key: teamBKey, value: "teamb-private", is_secret: false, description: "Team B private", team_id: teamBId },
    ]) {
      const createdVar = await json<{ id: number }>(
        await page.request.post("/api/variables", { data: payload }),
      );
      createdVarIds.push(createdVar.id);
    }

    const editorContext = await browser.newContext();
    const editorPage = await editorContext.newPage();
    try {
      await signIn(editorPage, editorUser, editorPass);
      await editorPage.goto(`/tasks/${dagId}/design`);
      await expect(editorPage.locator(".react-flow__node")).toHaveCount(4);

      // Start and Empty nodes do not show the Variables reference block.
      await editorPage.getByTestId("operator-node-start").click();
      await expect(editorPage.getByTestId("inspector-variables-block")).toHaveCount(0);
      await editorPage.getByTestId("operator-node-empty1").click();
      await expect(editorPage.getByTestId("inspector-variables-block")).toHaveCount(0);

      // SQL node: collapsed by default with count (Task + Global + TeamA + TeamA secret = 4; TeamB hidden).
      await editorPage.getByTestId("operator-node-sql1").click();
      const varsBlock = editorPage.getByTestId("inspector-variables-block");
      await expect(varsBlock).toHaveAttribute("data-expanded", "false");
      await expect(varsBlock).toContainText("4 available");

      await varsBlock.locator("button.inspector-block__header").click();
      await expect(varsBlock).toHaveAttribute("data-expanded", "true");
      await expect(editorPage.getByTestId("inspector-variables-tip")).toContainText(
        "Use {{ var.KEY }} in SQL",
      );
      await expect(editorPage.getByTestId(`var-ref-item-${taskVarKey}`)).toContainText("Task");
      await expect(editorPage.getByTestId(`var-ref-item-${globalKey}`)).toContainText("Global");
      await expect(editorPage.getByTestId(`var-ref-item-${teamAKey}`)).toContainText(
        `Team: ${teamAName}`,
      );
      await expect(editorPage.getByTestId(`var-ref-secret-${teamASecretKey}`)).toBeVisible();
      await expect(editorPage.getByTestId(`var-ref-item-${teamBKey}`)).toHaveCount(0);
      await expect(editorPage.locator("body")).not.toContainText(secretValue);

      // SQL copy button uses {{ var.<KEY> }} only.
      await expect(
        varsBlock.getByRole("button", { name: `Copy {{ var.${teamASecretKey} }}` }),
      ).toBeVisible();
      await expect(
        varsBlock.getByRole("button", { name: `Copy taskops.variable("${teamASecretKey}")` }),
      ).toHaveCount(0);

      // Capture Light & Dark screenshots of SQL Transaction mode + Variables panel.
      await setTheme(editorPage, "light");
      await maybeShot(editorPage, "w8-pr2-design-vars-sql-light.png");
      await setTheme(editorPage, "dark");
      await maybeShot(editorPage, "w8-pr2-design-vars-sql-dark.png");
      await setTheme(editorPage, "light");

      // Autocomplete in SQL editor suggests Task, Team, and Global variables (never Team B).
      const sqlEditor = editorPage.locator('#design-inspector [data-field="sql"] .cm-content');
      await sqlEditor.click();
      await editorPage.keyboard.press("End");
      await editorPage.keyboard.type(" {{ var.");
      const completionList = editorPage.locator(".cm-tooltip-autocomplete");
      await expect(completionList).toBeVisible();
      await expect(completionList).toContainText(taskVarKey);
      await expect(completionList).toContainText(teamAKey);
      await expect(completionList).toContainText(globalKey);
      await expect(completionList).not.toContainText(teamBKey);

      // Verify autocomplete contrast in both Light and Dark themes.
      await setTheme(editorPage, "light");
      await assertAutocompleteContrast(editorPage, '#design-inspector [data-field="sql"]', "light");
      await setTheme(editorPage, "dark");
      await assertAutocompleteContrast(editorPage, '#design-inspector [data-field="sql"]', "dark");
      await maybeShot(editorPage, "w8-pr2-design-vars-sql-autocomplete-dark.png");
      await setTheme(editorPage, "light");
      await editorPage.keyboard.press("Escape");

      // Python node: primary copy is taskops.variable("<KEY>") + secondary {{ var.<KEY> }}.
      await editorPage.getByTestId("operator-node-py1").click();
      const pyVarsBlock = editorPage.getByTestId("inspector-variables-block");
      await pyVarsBlock.locator("button.inspector-block__header").click();
      await expect(editorPage.getByTestId("inspector-variables-tip")).toContainText(
        'taskops.variable("KEY")',
      );
      await expect(
        pyVarsBlock.getByRole("button", { name: `Copy taskops.variable("${teamASecretKey}")` }),
      ).toBeVisible();
      await expect(
        pyVarsBlock.getByRole("button", { name: `Copy {{ var.${teamASecretKey} }}` }),
      ).toBeVisible();
    } finally {
      await editorContext.close();
    }
  } finally {
    for (const id of createdVarIds) {
      await cleanupById(page.request, `/api/variables/${id}`);
    }
    if (dagId !== null) await cleanupById(page.request, `/api/dags/${dagId}`);
    if (folderId !== null) await cleanupById(page.request, `/api/folders/${folderId}`);
    if (teamAId !== null) await cleanupById(page.request, `/api/teams/${teamAId}`);
    if (teamBId !== null) await cleanupById(page.request, `/api/teams/${teamBId}`);
  }
});

test("sql_execute unifies Transaction mode across all 3 options and auto-syncs XCom with Publish result", async ({
  page,
}) => {
  await signIn(page);
  const created = await json<{ id: number }>(
    await page.request.post("/api/dags", {
      data: { name: `W8 SQL UX ${Date.now()}`, concurrency: 1 },
    }),
  );
  const dagId = created.id;

  try {
    const draftResp = await page.request.put(`/api/dags/${dagId}/draft`, {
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
              id: "sql1",
              display_name: "Run SQL",
              operator: "sql_execute",
              config: { data_source: "warehouse", sql: "SELECT 1" },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 280, y: 120 },
            },
          ],
          edges: [{ source: "start", target: "sql1" }],
          variables: [],
        },
      },
    });
    expect(draftResp.status()).toBe(200);

    await page.goto(`/tasks/${dagId}/design`);
    await page.getByTestId("operator-node-sql1").click();

    // Legacy switches are replaced by a single Transaction mode Select.
    const txBlock = page.locator("#design-inspector").getByText("Execution Options");
    await expect(txBlock).toBeVisible();
    await expect(page.locator('#design-inspector [data-field="allow_multi_statement"] [role="switch"]')).toHaveCount(0);
    await expect(page.locator('#design-inspector [data-field="autocommit"] [role="switch"]')).toHaveCount(0);

    const txSelect = page.getByLabel("Transaction mode", { exact: true });
    await expect(txSelect).toContainText("Single statement (commit on success)");

    const saveDraftAndWait = async () => {
      const savedPromise = page.waitForResponse(
        (response) =>
          response.url().includes(`/api/dags/${dagId}/draft`) &&
          response.request().method() === "PUT" &&
          response.status() === 200,
      );
      await page.getByRole("button", { name: "Save draft" }).click();
      await savedPromise;
      await expect(page.getByText("Draft saved").last()).toBeVisible();
    };

    // Switch to multi_tx and verify saved JSON.
    await chooseSelect(txSelect, "Multiple statements (one transaction)");
    await saveDraftAndWait();
    let draft = await json<{ definition: { nodes: Array<{ id: string; config: Record<string, unknown>; pass_output_to_downstream?: boolean }> } }>(
      await page.request.get(`/api/dags/${dagId}/draft`),
    );
    let sqlNode = draft.definition.nodes.find((n) => n.id === "sql1")!;
    expect(sqlNode.config.allow_multi_statement).toBe(true);
    expect(sqlNode.config.autocommit).toBeUndefined();

    // Switch to autocommit and verify saved JSON.
    await chooseSelect(txSelect, "No transaction / DDL (autocommit)");
    await saveDraftAndWait();
    draft = await json(await page.request.get(`/api/dags/${dagId}/draft`));
    sqlNode = draft.definition.nodes.find((n) => n.id === "sql1")!;
    expect(sqlNode.config.allow_multi_statement).toBeUndefined();
    expect(sqlNode.config.autocommit).toBe(true);

    // Switch back to single_tx and verify saved JSON.
    await chooseSelect(txSelect, "Single statement (commit on success)");
    await saveDraftAndWait();
    draft = await json(await page.request.get(`/api/dags/${dagId}/draft`));
    sqlNode = draft.definition.nodes.find((n) => n.id === "sql1")!;
    expect(sqlNode.config.allow_multi_statement).toBeUndefined();
    expect(sqlNode.config.autocommit).toBeUndefined();

    // Publish result two-way sync with Share output (XCom).
    const publishSelect = page.locator('#design-inspector [data-field="fetch_mode"] [role="combobox"]');
    await chooseSelect(publishSelect, "Scalar (first row, first column)");
    await expect(page.getByTestId("sql-execute-xcom-confirmed")).toBeVisible();
    await saveDraftAndWait();
    draft = await json(await page.request.get(`/api/dags/${dagId}/draft`));
    sqlNode = draft.definition.nodes.find((n) => n.id === "sql1")!;
    expect(sqlNode.config.fetch_mode).toBe("scalar");
    expect(sqlNode.pass_output_to_downstream).toBe(true);

    await chooseSelect(publishSelect, "Do not publish");
    await expect(page.getByTestId("sql-execute-xcom-confirmed")).toHaveCount(0);
    await saveDraftAndWait();
    draft = await json(await page.request.get(`/api/dags/${dagId}/draft`));
    sqlNode = draft.definition.nodes.find((n) => n.id === "sql1")!;
    expect(sqlNode.config.fetch_mode).toBeUndefined();
    expect(sqlNode.pass_output_to_downstream).toBe(false);
  } finally {
    await cleanupById(page.request, `/api/dags/${dagId}`);
  }
});

test("expanded SQL editor modal supports maximize/restore, resize, Esc close, live sync, and Light/Dark visuals", async ({
  page,
}) => {
  await signIn(page);
  const created = await json<{ id: number }>(
    await page.request.post("/api/dags", {
      data: { name: `W8 Modal ${Date.now()}`, concurrency: 1 },
    }),
  );
  const dagId = created.id;

  try {
    const initialSql = [
      "-- Daily aggregation query",
      "SELECT",
      "  order_id,",
      "  COUNT(*) AS total_rows",
      "FROM orders",
      "WHERE event_date = '{{ ds }}'",
      "GROUP BY order_id;",
    ].join("\n");

    const draftResp = await page.request.put(`/api/dags/${dagId}/draft`, {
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
              id: "sql1",
              display_name: "Daily orders",
              operator: "sql_execute",
              config: { data_source: "warehouse", sql: initialSql },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 280, y: 120 },
            },
          ],
          edges: [{ source: "start", target: "sql1" }],
          variables: [
            { name: "modal_env", value: "prod" },
            { name: "modal_region", value: "ap-east-1" },
          ],
        },
      },
    });
    expect(draftResp.status()).toBe(200);

    await page.goto(`/tasks/${dagId}/design`);
    await page.getByTestId("operator-node-sql1").click();

    await page.locator('#design-inspector [data-field="sql"]').getByRole("button", { name: "Expand" }).click();
    const dialog = page.locator('[data-source-editor-layer] [role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Daily orders · SQL");
    await expect(dialog).toContainText("SQL");
    await expect(dialog).toContainText("7 lines");
    await expect(dialog).toContainText("Esc to close");

    // Capture Light & Dark screenshots of the redesigned modal.
    await setTheme(page, "light");
    await maybeShot(page, "w8-pr2-sql-modal-light.png");
    await setTheme(page, "dark");
    await maybeShot(page, "w8-pr2-sql-modal-dark.png");

    // Verify Dark mode SQL keyword & comment syntax highlighting contrast (>= 4.5:1).
    const syntaxContrast = await page.evaluate(() => {
      function parseRgba(input: string): [number, number, number, number] {
        const match = input.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i);
        if (!match) return [0, 0, 0, 0];
        return [
          Number(match[1]),
          Number(match[2]),
          Number(match[3]),
          match[4] === undefined ? 1 : Number(match[4]),
        ];
      }
      function lum([r, g, b]: [number, number, number]): number {
        const ch = (c: number) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      }
      const body = document.querySelector("[data-source-editor-layer] .source-editor-dialog__body");
      const bgRgba = body ? parseRgba(getComputedStyle(body).backgroundColor) : [17, 17, 21, 1];
      const bg: [number, number, number] = [bgRgba[0], bgRgba[1], bgRgba[2]];
      const spans = Array.from(
        document.querySelectorAll("[data-source-editor-layer] .cm-line span"),
      );
      const pick = (text: string) => {
        const el = spans.find((s) => s.textContent?.trim() === text);
        if (!el) return null;
        const color = getComputedStyle(el).color;
        const fg = parseRgba(color);
        const l1 = Math.max(lum([fg[0], fg[1], fg[2]]), lum(bg));
        const l2 = Math.min(lum([fg[0], fg[1], fg[2]]), lum(bg));
        return { ratio: Number(((l1 + 0.05) / (l2 + 0.05)).toFixed(2)), color };
      };
      return {
        select: pick("SELECT"),
        comment: pick("-- Daily aggregation query"),
        bg: `rgb(${bg.join(", ")})`,
      };
    });
    expect(syntaxContrast.select, `SELECT span missing on bg=${syntaxContrast.bg}`).not.toBeNull();
    expect(
      syntaxContrast.select!.ratio,
      `Dark SELECT contrast ${syntaxContrast.select!.ratio}:1 (${syntaxContrast.select!.color} on ${syntaxContrast.bg})`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(syntaxContrast.comment, `SQL comment span missing on bg=${syntaxContrast.bg}`).not.toBeNull();
    expect(
      syntaxContrast.comment!.ratio,
      `Dark comment contrast ${syntaxContrast.comment!.ratio}:1 (${syntaxContrast.comment!.color} on ${syntaxContrast.bg})`,
    ).toBeGreaterThanOrEqual(4.5);

    // Verify modal stacking layer stays above toast container.
    const zLayers = await page.evaluate(() => {
      const layer = document.querySelector("[data-source-editor-layer]");
      const scrimZ = layer ? Number(getComputedStyle(layer).zIndex) : 0;
      const toastContainer = Array.from(document.querySelectorAll("div")).find((el) =>
        el.className.includes("top-2") && el.className.includes("z-[100]"),
      );
      const toastZ = toastContainer ? Number(getComputedStyle(toastContainer).zIndex) : 0;
      return { scrimZ, toastZ };
    });
    expect(zLayers.scrimZ).toBeGreaterThan(zLayers.toastZ);

    await setTheme(page, "light");

    // Maximize and restore.
    const defaultBox = (await dialog.boundingBox())!;
    await dialog.getByRole("button", { name: "Maximize" }).click();
    await expect(dialog).toHaveAttribute("data-maximized", "true");
    const maxBox = (await dialog.boundingBox())!;
    expect(maxBox.width).toBeGreaterThan(defaultBox.width);
    expect(maxBox.height).toBeGreaterThan(defaultBox.height);

    await dialog.getByRole("button", { name: "Restore" }).click();
    await expect(dialog).toHaveAttribute("data-maximized", "false");
    const restoredBox = (await dialog.boundingBox())!;
    expect(Math.round(restoredBox.width)).toBe(Math.round(defaultBox.width));

    // Resize via bottom-right handle.
    const handle = dialog.getByTestId("source-editor-resize-handle");
    const handleBox = (await handle.boundingBox())!;
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      handleBox.x + handleBox.width / 2 + 80,
      handleBox.y + handleBox.height / 2 + 40,
    );
    await page.mouse.up();
    const resizedBox = (await dialog.boundingBox())!;
    expect(resizedBox.width).toBeGreaterThan(restoredBox.width + 40);

    // Open {{ var. autocomplete inside expanded modal, verify Dark/Light contrast & capture screenshot.
    const cm = dialog.locator(".cm-content");
    await cm.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n-- {{ var.");
    const modalCompletions = dialog.locator(".cm-tooltip-autocomplete");
    await expect(modalCompletions).toBeVisible();
    await expect(modalCompletions).toContainText("modal_env");
    await expect(modalCompletions).toContainText("modal_region");
    await setTheme(page, "dark");
    await assertAutocompleteContrast(page, "[data-source-editor-layer]", "dark");
    await maybeShot(page, "w8-pr2-sql-modal-dark-autocomplete.png");
    await setTheme(page, "light");
    await assertAutocompleteContrast(page, "[data-source-editor-layer]", "light");

    // First Esc closes autocomplete while modal remains open.
    await page.keyboard.press("Escape");
    await expect(modalCompletions).toBeHidden();
    await expect(dialog).toBeVisible();

    // Live edit sync inside modal + second Esc closes modal.
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n-- w8-live-sync");
    await expect(dialog).toContainText("9 lines");
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-source-editor-layer]")).toBeHidden();

    // Verify synced value in inline editor and saved draft.
    await expect(page.locator('#design-inspector [data-field="sql"] .cm-content')).toContainText(
      "-- w8-live-sync",
    );
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved")).toBeVisible();
    const draft = await json<{ definition: { nodes: Array<{ id: string; config: { sql?: string } }> } }>(
      await page.request.get(`/api/dags/${dagId}/draft`),
    );
    const savedSql = draft.definition.nodes.find((n) => n.id === "sql1")?.config.sql ?? "";
    expect(savedSql).toContain("-- w8-live-sync");
  } finally {
    await cleanupById(page.request, `/api/dags/${dagId}`);
  }
});
