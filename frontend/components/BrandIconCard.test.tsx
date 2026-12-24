import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/envBadge", () => ({
  useSystemEnv: () => ({
    environment_label: "DEV",
    environment_tone: "neutral",
    brand_icon_version: null,
  }),
}));

vi.mock("@/components/ui/kit", async () => {
  const actual = await vi.importActual<typeof import("@/components/ui/kit")>(
    "@/components/ui/kit",
  );
  return {
    ...actual,
    App: {
      ...actual.App,
      useApp: () => ({
        message: {
          success: vi.fn(),
          error: vi.fn(),
        },
      }),
    },
  };
});

import { BrandIconCard, MAX_BRAND_ICON_BYTES } from "@/components/BrandIconCard";

describe("BrandIconCard", () => {
  it("allows uploads up to 5 MB and explains auto-optimization", () => {
    expect(MAX_BRAND_ICON_BYTES).toBe(5 * 1024 * 1024);
    const html = renderToStaticMarkup(<BrandIconCard />);
    expect(html).toContain("up to 5 MB");
    expect(html).toContain("automatically resized and");
    expect(html).toContain("optimized for sidebar and favicon use");
    expect(html).not.toContain("512 KB");
  });
});
