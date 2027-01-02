import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function ok(response: APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response;
}

async function seedRun(page: Page): Promise<{ dagId: number; runId: number }> {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const created = await ok(
    await page.request.post("/api/dags", {
      data: { name: `E2E layout polish run ${suffix}`, concurrency: 2 },
    }),
  );
  const dagId = ((await created.json()) as { id: number }).id;
  const version = await ok(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: {
        definition: {
          nodes: [
            {
              id: "start",
              display_name: "Start",
              operator: "start",
              config: {},
              position: { x: 40, y: 120 },
            },
            {
              id: "step",
              display_name: "Step",
              operator: "bash",
              config: { command: "echo E2E_HINT_OUTPUT" },
              position: { x: 280, y: 120 },
            },
          ],
          edges: [{ source: "start", target: "step" }],
          variables: [],
        },
      },
    }),
  );
  expect(version.status()).toBe(201);
  const triggered = await ok(
    await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} }),
  );
  const runId = ((await triggered.json()) as { id: number }).id;
  await expect
    .poll(
      async () => {
        const body = (await (await page.request.get(`/api/runs/${runId}`)).json()) as {
          status: string;
        };
        return body.status;
      },
      { timeout: 45_000 },
    )
    .toBe("success");
  return { dagId, runId };
}

test("workspace brand truncates without overlapping navigation, admin, or search at 1280x720", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const envResponse = await ok(await page.request.get("/api/system/env"));
  const env = (await envResponse.json()) as Record<string, unknown>;
  const longName = "Lucas Regional Data Platform Operations";
  await page.route("**/api/system/env", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...env,
        environment_label: "DEV",
        environment_tone: "neutral",
        workspace_name: longName,
      }),
    });
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/runs");
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible({ timeout: 20_000 });

  const brandName = page.getByTestId("workspace-brand-name");
  await expect(brandName).toBeVisible();
  await expect(brandName).toHaveText(longName);
  await expect(brandName).toHaveAttribute("title", longName);
  await expect(brandName).toHaveClass(/max-w-\[160px\]/);
  await expect(brandName).toHaveClass(/overflow-hidden/);
  await expect(brandName).toHaveClass(/text-ellipsis/);
  await expect(brandName).toHaveClass(/whitespace-nowrap/);
  const envBadge = page.getByTestId("environment-badge");
  await expect(envBadge).toBeVisible();
  await expect(envBadge).toHaveText("DEV");
  await expect(envBadge).toHaveAttribute("data-tone", "neutral");

  const geometry = await page.evaluate(() => {
    const brand = document.querySelector<HTMLElement>('[data-testid="workspace-brand-name"]');
    const brandLink = brand?.closest("a");
    const nav = document.querySelector<HTMLElement>('nav[aria-label="Primary"]');
    const admin = Array.from(
      document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Primary"] a'),
    ).find((link) => link.textContent?.trim() === "Admin");
    const search = document.querySelector<HTMLElement>('button[aria-label="Open command palette"]');
    const badge = document.querySelector<HTMLElement>('[data-testid="environment-badge"]');
    const rect = (element: Element | null | undefined) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
    };
    return {
      brandScrollWidth: brand?.scrollWidth ?? 0,
      brandClientWidth: brand?.clientWidth ?? 0,
      brandLink: rect(brandLink),
      nav: rect(nav),
      admin: rect(admin),
      search: rect(search),
      badge: rect(badge),
      badgeFlexShrink: badge ? getComputedStyle(badge).flexShrink : null,
      badgeScrollWidth: badge?.scrollWidth ?? 0,
      badgeClientWidth: badge?.clientWidth ?? 0,
      viewportWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    };
  });
  expect(geometry.brandScrollWidth).toBeGreaterThan(geometry.brandClientWidth);
  expect(geometry.brandLink).not.toBeNull();
  expect(geometry.nav).not.toBeNull();
  expect(geometry.admin).not.toBeNull();
  expect(geometry.search).not.toBeNull();
  expect(geometry.badge).not.toBeNull();
  expect(geometry.badgeFlexShrink).toBe("0");
  expect(geometry.badgeScrollWidth).toBeLessThanOrEqual(geometry.badgeClientWidth + 1);
  expect(geometry.brandLink!.right).toBeLessThanOrEqual(geometry.nav!.left + 1);
  expect(geometry.brandLink!.right).toBeLessThanOrEqual(geometry.search!.left + 1);
  expect(geometry.badge!.right).toBeLessThanOrEqual(geometry.nav!.left + 1);
  expect(geometry.badge!.right).toBeLessThanOrEqual(geometry.search!.left + 1);
  expect(geometry.admin!.right).toBeLessThanOrEqual(geometry.search!.left + 1);
  expect(geometry.search!.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.docScrollWidth).toBeLessThanOrEqual(geometry.docClientWidth + 1);
  await page.unroute("**/api/system/env");
});

test("admin Roles copy covers the four system roles and custom roles", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.goto("/admin?tab=roles");
  await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "System and custom roles" })).toBeVisible();
  const description = page.getByText(
    /Four built-in system roles \(Viewer, Runner, Operator, and Editor\) plus any custom roles/,
  );
  await expect(description).toBeVisible();
  await expect(page.getByText("Custom roles", { exact: true })).toHaveCount(0);
});

test("run detail hint wraps fully above the actions at 375px", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { dagId, runId } = await seedRun(page);
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/runs/${runId}`);
    await expect(page.getByRole("heading", { name: `Run ${runId}` })).toBeVisible({
      timeout: 20_000,
    });
    const hint = page.getByTestId("run-canvas-hint");
    await expect(hint).toHaveText(
      "Click a node to inspect its logs, XCom and artifacts; click empty canvas for all.",
    );
    const measure = () =>
      page.evaluate(() => {
        const hintElement = document.querySelector<HTMLElement>('[data-testid="run-canvas-hint"]');
        const actions = document.querySelector<HTMLElement>(".run-detail-canvas__actions");
        const hintBox = hintElement?.getBoundingClientRect();
        const actionsBox = actions?.getBoundingClientRect();
        return {
          whiteSpace: hintElement ? getComputedStyle(hintElement).whiteSpace : "",
          textOverflow: hintElement ? getComputedStyle(hintElement).textOverflow : "",
          hintBox: hintBox
            ? {
                top: hintBox.top,
                bottom: hintBox.bottom,
                left: hintBox.left,
                right: hintBox.right,
                height: hintBox.height,
                width: hintBox.width,
              }
            : null,
          actionsBox: actionsBox
            ? {
                top: actionsBox.top,
                bottom: actionsBox.bottom,
                left: actionsBox.left,
                right: actionsBox.right,
              }
            : null,
          scrollWidth: hintElement?.scrollWidth ?? 0,
          clientWidth: hintElement?.clientWidth ?? 0,
          scrollHeight: hintElement?.scrollHeight ?? 0,
          clientHeight: hintElement?.clientHeight ?? 0,
          viewportWidth: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          docClientWidth: document.documentElement.clientWidth,
        };
      });
    const initial = await measure();
    expect(initial.whiteSpace).toBe("normal");
    expect(initial.hintBox).not.toBeNull();
    expect(initial.actionsBox).not.toBeNull();
    expect(initial.hintBox!.height).toBeGreaterThan(30);
    expect(initial.hintBox!.bottom).toBeLessThanOrEqual(initial.actionsBox!.top + 1);
    expect(initial.hintBox!.right).toBeLessThanOrEqual(initial.viewportWidth);
    expect(initial.scrollWidth).toBeLessThanOrEqual(initial.clientWidth + 1);
    expect(initial.scrollHeight).toBeLessThanOrEqual(initial.clientHeight + 1);
    expect(initial.docScrollWidth).toBeLessThanOrEqual(initial.docClientWidth + 1);

    await page.locator(".react-flow__node").filter({ hasText: "Step" }).click();
    await expect(hint).toHaveText(
      "Click a node to inspect its logs, XCom and artifacts; click empty canvas for all.",
    );
    const selected = await measure();
    expect(selected.whiteSpace).toBe("normal");
    expect(selected.textOverflow).not.toBe("ellipsis");
    expect(selected.hintBox!.height).toBeGreaterThanOrEqual(17);
    expect(selected.hintBox!.bottom).toBeLessThanOrEqual(selected.actionsBox!.top + 1);
    expect(selected.scrollWidth).toBeLessThanOrEqual(selected.clientWidth + 1);
    expect(selected.scrollHeight).toBeLessThanOrEqual(selected.clientHeight + 1);
  } finally {
    await page.request.delete(`/api/dags/${dagId}`).catch(() => undefined);
  }
});

test("connection types persist in the URL, remove one value, and keep legacy history working", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto("/connections");
  const bar = page.getByTestId("connections-filter-bar");
  await expect(bar).toBeVisible({ timeout: 20_000 });
  const chips = page.getByTestId("active-filter-chips");
  const typeParams = () => new URL(page.url()).searchParams.getAll("type");

  await bar.getByLabel("Type filter").click();
  const popover = page.getByTestId("facet-popover");
  await expect(popover).toBeVisible();
  await page.locator('[role="option"][data-value="sources"]').click();
  await page.locator('[role="option"][data-value="http"]').click();
  await expect.poll(typeParams).toEqual(["sources", "http"]);
  await popover.getByRole("button", { name: "Done", exact: true }).click();
  await expect(bar.getByLabel("Type filter")).toContainText("Data sources +1");
  await expect(chips).toContainText("Type: Data sources");
  await expect(chips).toContainText("Type: HTTP");

  await page.reload();
  await expect(bar.getByLabel("Type filter")).toContainText("Data sources +1");
  await expect(chips).toContainText("Type: Data sources");
  await expect(chips).toContainText("Type: HTTP");
  expect(new URL(page.url()).searchParams.getAll("type")).toEqual(["sources", "http"]);

  const historyBefore = await page.evaluate(() => window.history.length);
  await page.getByRole("button", { name: "Remove Type: Data sources chip" }).click();
  await expect(chips).not.toContainText("Type: Data sources");
  await expect(chips).toContainText("Type: HTTP");
  await expect.poll(typeParams).toEqual(["http"]);
  await expect(chips.getByRole("button", { name: "Clear all" })).toBeVisible();

  await chips.getByRole("button", { name: "Clear all" }).click();
  await expect(page.getByTestId("active-filter-chips")).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).search).toBe("");
  expect(page.url()).not.toContain("tab=");
  expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);

  // Legacy bookmarks seed the Type filter and remain shareable.
  await page.goto("/connections?tab=smtp");
  await expect(bar.getByLabel("Type filter")).toContainText("SMTP");
  await expect(chips).toContainText("Type: SMTP");

  await page.goto("/connections?tab=http");
  await expect(bar.getByLabel("Type filter")).toContainText("HTTP");
  await expect(chips).toContainText("Type: HTTP");
  await bar.getByLabel("Type filter").click();
  await page.locator('[role="option"][data-value="smtp"]').click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(typeParams).toEqual(["http", "smtp"]);
  expect(new URL(page.url()).searchParams.has("tab")).toBe(false);

  // Back/forward restores the replaced multi-select URL and the legacy entry.
  await page.goto("/connections?tab=smtp");
  await expect(bar.getByLabel("Type filter")).toContainText("SMTP");
  await page.goBack();
  await expect(page).toHaveURL(/\/connections\?type=http&type=smtp$/);
  await expect(bar.getByLabel("Type filter")).toContainText("HTTP +1");
  await expect(chips).toContainText("Type: HTTP");
  await expect(chips).toContainText("Type: SMTP");
  await page.goForward();
  await expect(page).toHaveURL(/\/connections\?tab=smtp$/);
  await expect(bar.getByLabel("Type filter")).toContainText("SMTP");
  await expect(chips).toContainText("Type: SMTP");
});

test("users search uses one custom clear control and a wider text field", async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.goto("/admin?tab=users");
  const bar = page.getByTestId("users-filter-bar");
  await expect(bar).toBeVisible({ timeout: 20_000 });
  const search = bar.getByLabel("Search users");
  await expect(search).toHaveAttribute("type", "text");
  const width = await search.evaluate((element) => element.getBoundingClientRect().width);
  expect(width).toBeGreaterThanOrEqual(220);

  await search.fill("admin");
  await expect(bar.getByRole("button", { name: "Clear search" })).toHaveCount(1);
  const buttonsInField = await search.evaluate(
    (element) => element.closest("label")?.querySelectorAll("button").length ?? 0,
  );
  expect(buttonsInField).toBe(1);
  await bar.getByRole("button", { name: "Clear search" }).click();
  await expect(search).toHaveValue("");
});
