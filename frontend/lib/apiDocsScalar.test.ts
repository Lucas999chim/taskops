import { describe, expect, it } from "vitest";

import { buildScalarConfiguration } from "./apiDocsScalar";

const SPEC = { openapi: "3.1.0", paths: { "/auth/token": { post: {} } } };

describe("buildScalarConfiguration", () => {
  it("renders the supplied schema without a request proxy", () => {
    const config = buildScalarConfiguration(SPEC, false);
    expect(config.content).toBe(SPEC);
    expect(config.proxyUrl).toBe("");
    expect(config.telemetry).toBe(false);
  });

  it("keeps every optional remote surface disabled", () => {
    const config = buildScalarConfiguration(SPEC, false);
    expect(config.hideClientButton).toBe(true);
    expect(config.showDeveloperTools).toBe("never");
    expect(config.mcp).toEqual({ disabled: true });
    expect(config.agent).toEqual({ disabled: true });
    expect(config.documentDownloadType).toBe("none");
    expect(config.withDefaultFonts).toBe(false);
  });

  it("follows the TaskOps color mode", () => {
    expect(buildScalarConfiguration(SPEC, true)).toMatchObject({
      darkMode: true,
      forceDarkModeState: "dark",
    });
    expect(buildScalarConfiguration(SPEC, false)).toMatchObject({
      darkMode: false,
      forceDarkModeState: "light",
    });
  });
});
