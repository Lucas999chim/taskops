import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, password = PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("sign in, create a task, and land on its design page", async ({ page }) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();

  const session = (await page.context().cookies()).find((cookie) => cookie.name === "session");
  expect(session).toBeTruthy();
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe("Lax");
  expect(session?.path).toBe("/");
  // The cookie mirrors the backend's 12-hour absolute TTL.
  expect(session?.expires ?? 0).toBeGreaterThan(Date.now() / 1000 + 11 * 60 * 60);
  expect(await page.evaluate(() => document.cookie)).not.toContain("session=");

  const me = await page.request.get("/api/auth/me");
  expect(me.status()).toBe(200);
  expect(me.headers()["cache-control"]).toBe("private, no-store");
  expect(me.headers()["vary"]).toContain("Cookie");

  await page.getByTestId("explorer-new-menu-trigger").click();
  await page.getByRole("menuitem", { name: /New task/ }).click();
  await page.getByPlaceholder("Task name").fill(`E2E smoke ${Date.now()}`);
  await page.getByRole("button", { name: "Create" }).click();

  await expect(page).toHaveURL(/\/tasks\/\d+\?tab=design$/);
  await expect(page.getByText("Design", { exact: true }).first()).toBeVisible();
});

test("a wrong password stays on the sign-in page", async ({ page }) => {
  await signIn(page, "definitely-wrong");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText("Username or password is incorrect")).toBeVisible();
});

test("logout clears the HttpOnly session and the BFF rejects anonymous API calls", async ({
  page,
}) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/$/);

  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect((await page.context().cookies()).find((cookie) => cookie.name === "session")).toBeUndefined();
  expect(await page.evaluate(() => document.cookie)).not.toContain("session=");

  const response = await page.request.get("/api/auth/me");
  expect(response.status()).toBe(401);
});

test("the BFF forwards X-Real-IP so each client IP has its own failure bucket", async ({
  request,
}) => {
  const seed = Date.now() % 60_000;
  const clientIp = (index: number) =>
    `198.18.${(seed + index * 7) % 250}.${((seed * 3 + index) % 250) + 1}`;
  const lockedIps = [0, 1, 2, 3, 4].map(clientIp);

  for (const [index, ip] of lockedIps.entries()) {
    const username = `bucket-${seed}-${index}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await request.post("/api/auth/login", {
        headers: { "x-real-ip": ip },
        data: { username, password: "definitely-wrong" },
      });
      expect(failed.status()).toBe(401);
    }
    // The IP bucket is full, so even the correct password is rejected here.
    const locked = await request.post("/api/auth/login", {
      headers: { "x-real-ip": ip },
      data: { username: USERNAME, password: PASSWORD },
    });
    expect(locked.status()).toBe(429);
    expect(locked.headers()["retry-after"]).toBeTruthy();
  }

  // A new IP is not affected by the five locked buckets.
  const fresh = await request.post("/api/auth/login", {
    headers: { "x-real-ip": clientIp(5) },
    data: { username: USERNAME, password: PASSWORD },
  });
  expect(fresh.status()).toBe(200);
});
