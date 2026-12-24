import {
  expect,
  request as playwrightRequest,
  test,
  type APIResponse,
  type Page,
} from "@playwright/test";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123";
const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHUlEQVR4nGNUTX79n4ECwESJ5lEDRg0YNWAwGQAALR4CkptD1kgAAAAASUVORK5CYII=",
  "base64",
);

async function ok(response: APIResponse): Promise<APIResponse> {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response;
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("admin uploads and resets a custom brand icon across header, login and favicon", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const api = await playwrightRequest.newContext({ baseURL: BASE_URL });
  const login = await ok(
    await api.post("/api/auth/login", {
      data: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
    }),
  );
  const adminHeaders = {
    Authorization: `Bearer ${(await login.json()).token as string}`,
  };
  async function cleanup() {
    try {
      await ok(await api.delete("/api/admin/settings/brand-icon", { headers: adminHeaders }));
    } catch {
      // Best-effort cleanup; the finally block also resets after the test.
    }
  }
  await cleanup();

  try {
    const brandResponses: Array<{ url: string; status: number }> = [];
    page.on("response", (response) => {
      if (response.url().includes("/api/system/brand-icon")) {
        brandResponses.push({ url: response.url(), status: response.status() });
      }
    });

    // Default state: no custom icon is requested and the TO mark is shown.
    await page.goto("/login");
    await expect(page.locator("main [data-testid='brand-mark']")).toHaveText("TO");
    await expect(page.locator("main img[alt='TaskOps']")).toHaveCount(0);
    expect(brandResponses).toEqual([]);

    await signIn(page);
    await expect(page.locator("header [data-testid='brand-mark']")).toHaveText("TO");
    await page.goto("/admin?tab=branding");
    const card = page.getByTestId("brand-icon-card");
    await expect(card).toBeVisible();
    await expect(card.getByTestId("brand-icon-status")).toHaveText(
      "Default TO mark active",
    );
    const fileInput = card.getByTestId("brand-icon-file");
    await expect(fileInput).toHaveAttribute("accept", ".png,.webp,.jpg,.jpeg,.ico");
    await expect(card.getByTestId("brand-icon-upload")).toBeDisabled();
    await expect(card.getByTestId("brand-icon-reset")).toBeDisabled();

    // Oversized files are stopped in the browser before any upload request.
    await fileInput.setInputFiles({
      name: "too-big.png",
      mimeType: "image/png",
      buffer: Buffer.alloc(5 * 1024 * 1024 + 1),
    });
    await expect(card.getByRole("alert")).toContainText("5 MB or smaller");
    await expect(card.getByTestId("brand-icon-upload")).toBeDisabled();
    await expect(card.getByTestId("brand-icon-status")).toHaveText(
      "Default TO mark active",
    );

    // Upload a real PNG through the Admin Branding card.
    await fileInput.setInputFiles({
      name: "brand-icon.png",
      mimeType: "image/png",
      buffer: PNG,
    });
    await expect(card.getByTestId("brand-icon-selected-file")).toContainText(
      "brand-icon.png",
    );
    await card.getByTestId("brand-icon-upload").click();

    await expect(card.getByTestId("brand-icon-status")).toHaveText("Custom icon active");
    const preview = card.getByTestId("brand-icon-preview-mark");
    await expect(preview).toHaveAttribute("alt", "TaskOps");
    await expect(preview).toHaveAttribute(
      "src",
      /^\/api\/system\/brand-icon\?v=[a-f0-9]{12}$/,
    );
    await expect
      .poll(() => preview.evaluate((element) => (element as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    const previewSrc = await preview.getAttribute("src");
    expect(previewSrc).not.toBeNull();

    // The shell header and browser favicon update immediately, without reload.
    const headerMark = page.locator("header a[aria-label='TaskOps home'] [data-testid='brand-mark']");
    await expect(headerMark).toHaveAttribute("src", previewSrc ?? "");
    await expect
      .poll(() =>
        headerMark.evaluate((element) => (element as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    const customFavicon = await page
      .locator('head link[rel~="icon"]')
      .first()
      .getAttribute("href");
    expect(customFavicon).toBe(previewSrc);

    // The public API serves the optimized raster bytes with safe headers, and
    // /system/env exposes only the version so the frontend can cache-bust it.
    const served = await ok(await api.get("/api/system/brand-icon"));
    const servedType = served.headers()["content-type"] ?? "";
    expect(servedType === "image/png" || servedType.startsWith("image/png;") || servedType.startsWith("image/webp")).toBe(true);
    expect(served.headers()["x-content-type-options"]).toBe("nosniff");
    expect(served.headers()["cache-control"]).toContain("public");
    expect((await served.body()).byteLength).toBeGreaterThan(0);
    const envResponse = await ok(await api.get("/api/system/env"));
    const env = await envResponse.json();
    expect(env.brand_icon_version).toMatch(/^[a-f0-9]{12}$/);

    // Anonymous /login shows the same custom icon and favicon with no 404s.
    const anonymous = await browser.newContext({ baseURL: BASE_URL });
    try {
      const loginPage = await anonymous.newPage();
      const anonymousBrandResponses: number[] = [];
      loginPage.on("response", (response) => {
        if (response.url().includes("/api/system/brand-icon")) {
          anonymousBrandResponses.push(response.status());
        }
      });
      await loginPage.goto("/login");
      const loginMark = loginPage.locator("main img[alt='TaskOps']");
      await expect(loginMark).toHaveAttribute("src", previewSrc ?? "");
      await expect
        .poll(() =>
          loginMark.evaluate((element) => (element as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0);
      await expect
        .poll(() =>
          loginPage
            .locator('head link[rel~="icon"]')
            .first()
            .getAttribute("href"),
        )
        .toBe(previewSrc);
      expect(anonymousBrandResponses.length).toBeGreaterThan(0);
      expect(anonymousBrandResponses.every((status) => status === 200)).toBe(true);
      await expect(loginPage.locator("main [data-testid='brand-mark']")).toHaveAttribute(
        "alt",
        "TaskOps",
      );
    } finally {
      await anonymous.close();
    }

    // Reset from the Branding card restores every default surface immediately.
    await page.goto("/admin?tab=branding");
    await expect(card.getByTestId("brand-icon-status")).toHaveText("Custom icon active");
    await expect(card.getByTestId("brand-icon-reset")).toBeEnabled();
    await card.getByTestId("brand-icon-reset").click();
    await expect(card.getByTestId("brand-icon-status")).toHaveText(
      "Default TO mark active",
    );
    await expect(
      card.locator('img[data-testid="brand-icon-preview-mark"]'),
    ).toHaveCount(0);
    await expect(card.getByTestId("brand-icon-preview-mark")).toHaveText("TO");
    await expect(page.locator("header [data-testid='brand-mark']")).toHaveText("TO");
    await expect(page.locator("header img[alt='TaskOps']")).toHaveCount(0);
    await expect
      .poll(async () => {
        const href = await page
          .locator('head link[rel~="icon"]')
          .first()
          .getAttribute("href");
        return href === "/favicon.ico" || href?.startsWith("/favicon.ico?") || false;
      })
      .toBe(true);

    const resetEnvResponse = await ok(await api.get("/api/system/env"));
    const resetEnv = await resetEnvResponse.json();
    expect(resetEnv.brand_icon_version).toBeNull();
    expect(
      (await api.get("/api/system/brand-icon", { headers: adminHeaders })).status(),
    ).toBe(404);

    // A fresh anonymous /login after reset uses the default mark and never
    // requests the custom brand-icon endpoint (zero 404 console noise).
    const afterReset = await browser.newContext({ baseURL: BASE_URL });
    try {
      const defaultLogin = await afterReset.newPage();
      const defaultBrandRequests: string[] = [];
      defaultLogin.on("request", (request) => {
        if (request.url().includes("/api/system/brand-icon")) {
          defaultBrandRequests.push(request.url());
        }
      });
      await defaultLogin.goto("/login");
      await expect(defaultLogin.locator("main [data-testid='brand-mark']")).toHaveText(
        "TO",
      );
      await expect(defaultLogin.locator("main img[alt='TaskOps']")).toHaveCount(0);
      expect(defaultBrandRequests).toEqual([]);
    } finally {
      await afterReset.close();
    }
  } finally {
    await cleanup();
    await api.dispose();
  }
});
