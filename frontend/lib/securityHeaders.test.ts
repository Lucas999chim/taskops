import { describe, expect, it } from "vitest";

import nextConfig from "../next.config";

describe("frontend security headers", () => {
  it("applies the three baseline headers to every path", async () => {
    const rules = await nextConfig.headers?.();
    const catchAll = rules?.find((rule) => rule.source === "/:path*");

    expect(catchAll?.headers).toEqual([
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    ]);
  });
});
