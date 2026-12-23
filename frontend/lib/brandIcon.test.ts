// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_BRAND_FAVICON,
  applyBrandFavicon,
  brandIconUrl,
  normalizeBrandIconVersion,
  readBrandIconVersion,
} from "@/lib/brandIcon";

afterEach(() => {
  document.head.innerHTML = "";
});

describe("brand icon helpers", () => {
  it("builds versioned public icon URLs only when a version is configured", () => {
    expect(brandIconUrl(null)).toBeNull();
    expect(brandIconUrl(undefined)).toBeNull();
    expect(brandIconUrl("   ")).toBeNull();
    expect(brandIconUrl("abc123def456")).toBe("/api/system/brand-icon?v=abc123def456");
    expect(brandIconUrl("a b")).toBe("/api/system/brand-icon?v=a%20b");
  });

  it("normalizes versions and reads upload response versions", () => {
    expect(normalizeBrandIconVersion("  abc123  ")).toBe("abc123");
    expect(normalizeBrandIconVersion("x".repeat(129))).toBeNull();
    expect(normalizeBrandIconVersion(42)).toBeNull();
    expect(readBrandIconVersion({ version: "abc123" })).toBe("abc123");
    expect(readBrandIconVersion({ version: null })).toBeNull();
    expect(readBrandIconVersion(null)).toBeNull();
  });

  it("updates existing favicon links and restores their default href on reset", () => {
    document.head.innerHTML = '<link rel="icon" href="/favicon.ico?build=7">';
    applyBrandFavicon("v1hash");
    const link = document.head.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    expect(link?.getAttribute("href")).toBe("/api/system/brand-icon?v=v1hash");
    expect(link?.dataset.taskopsBrandIconManaged).toBe("true");

    applyBrandFavicon("v2hash");
    expect(link?.getAttribute("href")).toBe("/api/system/brand-icon?v=v2hash");

    applyBrandFavicon(null);
    expect(link?.getAttribute("href")).toBe("/favicon.ico?build=7");
    expect(link?.dataset.taskopsBrandIconManaged).toBeUndefined();
  });

  it("creates a favicon link when none exists and points it back to the default on reset", () => {
    applyBrandFavicon("v1hash");
    const link = document.head.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("/api/system/brand-icon?v=v1hash");

    applyBrandFavicon(null);
    expect(link?.getAttribute("href")).toBe(DEFAULT_BRAND_FAVICON);
    expect(link?.dataset.taskopsBrandIconManaged).toBeUndefined();
  });

  it("leaves the default favicon untouched when no custom icon is configured", () => {
    document.head.innerHTML = '<link rel="icon" href="/favicon.ico">';
    applyBrandFavicon(null);
    const link = document.head.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    expect(link?.getAttribute("href")).toBe("/favicon.ico");
    expect(link?.dataset.taskopsBrandIconManaged).toBeUndefined();
  });
});
