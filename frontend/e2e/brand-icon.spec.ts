import { deflateSync } from "node:zlib";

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

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildLargePng(width: number, height: number): Buffer {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type None
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 4;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[offset] = seed & 0xff;
      raw[offset + 1] = (seed >>> 8) & 0xff;
      raw[offset + 2] = (seed >>> 16) & 0xff;
      raw[offset + 3] = 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 0 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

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

    // Upload a >1 MB PNG and verify the server automatically resizes and optimizes it.
    const largePng = buildLargePng(600, 600);
    expect(largePng.byteLength).toBeGreaterThan(1024 * 1024);
    expect(largePng.byteLength).toBeLessThan(5 * 1024 * 1024);
    await fileInput.setInputFiles({
      name: "large-brand-icon.png",
      mimeType: "image/png",
      buffer: largePng,
    });
    await expect(card.getByTestId("brand-icon-selected-file")).toContainText(
      "large-brand-icon.png",
    );
    await card.getByTestId("brand-icon-upload").click();
    await expect(card.getByTestId("brand-icon-status")).toHaveText("Custom icon active");
    const largePreview = card.getByTestId("brand-icon-preview-mark");
    await expect(largePreview).toHaveAttribute(
      "src",
      /^\/api\/system\/brand-icon\?v=[a-f0-9]{12}$/,
    );
    await expect
      .poll(() =>
        largePreview.evaluate((element) => ({
          naturalWidth: (element as HTMLImageElement).naturalWidth,
          naturalHeight: (element as HTMLImageElement).naturalHeight,
        })),
      )
      .toEqual({ naturalWidth: 256, naturalHeight: 256 });
    const largeServed = await ok(await api.get("/api/system/brand-icon"));
    const largeServedBytes = await largeServed.body();
    expect(largeServedBytes.byteLength).toBeGreaterThan(0);
    expect(largeServedBytes.byteLength).toBeLessThanOrEqual(256 * 1024);

    // Reset again so the post-reset anonymous /login check verifies clean default state.
    await card.getByTestId("brand-icon-reset").click();
    await expect(card.getByTestId("brand-icon-status")).toHaveText(
      "Default TO mark active",
    );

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
