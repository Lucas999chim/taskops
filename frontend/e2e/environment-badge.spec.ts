import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const TONES = ["red", "amber", "blue", "neutral"];

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("environment badge and title prefix appear on login and in the header without layout regression", async ({
  page,
  request,
}) => {
  // The BFF must answer this public endpoint without a session cookie, and
  // the payload must stay limited to display metadata.
  const envResponse = await request.get("/api/system/env");
  expect(envResponse.status()).toBe(200);
  const env = (await envResponse.json()) as {
    environment_label: string;
    environment_tone: string;
    brand_icon_version: string | null;
    workspace_name: string;
    workspace_tagline: string;
  };
  expect(Object.keys(env).sort()).toEqual([
    "brand_icon_version",
    "environment_label",
    "environment_tone",
    "workspace_name",
    "workspace_tagline",
  ]);
  expect(env.workspace_name).toBe("TaskOps");
  expect(env.workspace_tagline).toBe("Task control plane");
  expect(env.environment_label.length).toBeGreaterThan(0);
  expect(TONES).toContain(env.environment_tone);
  expect(
    env.brand_icon_version === null || typeof env.brand_icon_version === "string",
  ).toBe(true);
  const prefix = `[${env.environment_label}] `;
  const badge = page.getByTestId("environment-badge");

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/login");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText(env.environment_label);
  await expect(badge).toHaveAttribute("data-tone", env.environment_tone);
  await expect.poll(() => page.title()).toBe(`${prefix}Sign in · TaskOps`);
  const loginBadgeBox = await badge.boundingBox();
  expect(loginBadgeBox).not.toBeNull();
  if (loginBadgeBox) {
    expect(loginBadgeBox.x).toBeGreaterThanOrEqual(0);
    expect(loginBadgeBox.y).toBeGreaterThanOrEqual(0);
    expect(loginBadgeBox.x + loginBadgeBox.width).toBeLessThanOrEqual(1280);
    expect(loginBadgeBox.y + loginBadgeBox.height).toBeLessThanOrEqual(720);
  }

  await signIn(page);
  const header = page.locator("header");
  const headerBadge = header.getByTestId("environment-badge");
  await expect(headerBadge).toBeVisible();
  await expect(headerBadge).toHaveText(env.environment_label);
  await expect(headerBadge).toHaveAttribute("data-tone", env.environment_tone);
  await expect.poll(() => page.title()).toBe(`${prefix}Dashboard · TaskOps`);

  // Client-side navigation rewrites the metadata title; the prefix must
  // update cleanly without stacking a second copy.
  await header
    .locator('nav[aria-label="Primary"]')
    .getByRole("link", { name: "Tasks", exact: true })
    .click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect.poll(() => page.title()).toBe(`${prefix}Tasks · TaskOps`);
  expect((await page.title()).startsWith(`${prefix}${prefix}`)).toBe(false);
  await expect(headerBadge).toBeVisible();

  const layout = await page.evaluate(() => {
    const element = document.querySelector("header");
    if (!element) return null;
    const headerRect = element.getBoundingClientRect();
    const right = element.querySelector(":scope > div.ml-auto");
    const nav = element.querySelector('nav[aria-label="Primary"]');
    const badgeElement = element.querySelector('[data-testid="environment-badge"]');
    const rectOf = (node: Element | null) => {
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    };
    const rightItems = right
      ? Array.from(right.children)
          .map((child) => rectOf(child))
          .filter((rect): rect is NonNullable<typeof rect> => rect !== null && rect.width > 0 && rect.height > 0)
      : [];
    return {
      header: {
        top: headerRect.top,
        bottom: headerRect.bottom,
        left: headerRect.left,
        right: headerRect.right,
        height: headerRect.height,
      },
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      nav: rectOf(nav),
      badge: rectOf(badgeElement),
      right: rectOf(right),
      rightItems,
    };
  });

  expect(layout).not.toBeNull();
  if (!layout) return;
  expect(layout.header.height).toBeCloseTo(52, 1);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
  expect(layout.rightItems.length).toBeGreaterThan(0);
  for (const item of layout.rightItems) {
    expect(item.left).toBeGreaterThanOrEqual(layout.header.left);
    expect(item.right).toBeLessThanOrEqual(layout.header.right + 0.5);
    expect(item.top).toBeGreaterThanOrEqual(layout.header.top - 0.5);
    expect(item.bottom).toBeLessThanOrEqual(layout.header.bottom + 0.5);
  }
  expect(layout.badge).not.toBeNull();
  expect(layout.nav).not.toBeNull();
  expect(layout.right).not.toBeNull();
  if (layout.badge && layout.nav && layout.right) {
    expect(layout.badge.height).toBeLessThanOrEqual(24);
    expect(layout.badge.top).toBeGreaterThanOrEqual(layout.header.top);
    expect(layout.badge.bottom).toBeLessThanOrEqual(layout.header.bottom);
    expect(layout.badge.left).toBeGreaterThanOrEqual(layout.header.left);
    expect(layout.badge.right).toBeLessThanOrEqual(layout.nav.left + 0.5);
    expect(layout.nav.right).toBeLessThanOrEqual(layout.right.left + 0.5);
  }
});

test("a long environment label truncates on 390px without clipping the mobile menu", async ({
  page,
}) => {
  const longLabel = "CANARY-PRIMARY-EU-WEST-1";
  await page.route("**/api/system/env", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ environment_label: longLabel, environment_tone: "blue" }),
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/login");
  const loginBadge = page.getByTestId("environment-badge");
  await expect(loginBadge).toBeVisible();
  await expect(loginBadge).toHaveText(longLabel);
  await expect(loginBadge).toHaveAttribute("title", `Environment: ${longLabel}`);
  const loginOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(loginOverflow).toBeLessThanOrEqual(1);

  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);

  const header = page.locator("header");
  const badge = header.getByTestId("environment-badge");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText(longLabel);
  await expect(badge).toHaveAttribute("title", `Environment: ${longLabel}`);

  const styles = await badge.evaluate((element) => {
    const label = element.querySelector("span");
    const computed = label ? getComputedStyle(label) : null;
    const box = element.getBoundingClientRect();
    return {
      outerOverflow: getComputedStyle(element).overflow,
      innerTextOverflow: computed?.textOverflow,
      innerOverflow: computed?.overflow,
      innerWhiteSpace: computed?.whiteSpace,
      width: box.width,
    };
  });
  expect(styles.outerOverflow).toBe("hidden");
  expect(styles.innerTextOverflow).toBe("ellipsis");
  expect(styles.innerOverflow).toBe("hidden");
  expect(styles.innerWhiteSpace).toBe("nowrap");
  expect(styles.width).toBeLessThanOrEqual(120.5);

  const metrics = await page.evaluate(() => {
    const headerElement = document.querySelector("header");
    const menuButton = document.querySelector('button[aria-label="Open navigation menu"]');
    const badgeElement = document.querySelector('[data-testid="environment-badge"]');
    if (!headerElement || !menuButton || !badgeElement) return null;
    const menu = menuButton.getBoundingClientRect();
    const badgeBox = badgeElement.getBoundingClientRect();
    return {
      documentScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      headerScrollWidth: headerElement.scrollWidth,
      headerClientWidth: headerElement.clientWidth,
      menuLeft: menu.left,
      menuRight: menu.right,
      menuTop: menu.top,
      menuBottom: menu.bottom,
      badgeRight: badgeBox.right,
    };
  });
  expect(metrics).not.toBeNull();
  if (!metrics) return;
  expect(metrics.documentScrollWidth).toBeLessThanOrEqual(390);
  expect(metrics.documentScrollWidth).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(metrics.headerScrollWidth).toBeLessThanOrEqual(metrics.headerClientWidth + 1);
  expect(metrics.menuLeft).toBeGreaterThanOrEqual(0);
  expect(metrics.menuRight).toBeLessThanOrEqual(390);
  expect(metrics.menuTop).toBeGreaterThanOrEqual(0);
  expect(metrics.menuBottom).toBeLessThanOrEqual(52.5);
  expect(metrics.badgeRight).toBeLessThanOrEqual(metrics.menuLeft);

  await page.getByRole("button", { name: "Open navigation menu" }).click();
  await expect(page.locator("#mobile-navigation")).toBeVisible();
});
