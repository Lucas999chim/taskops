/**
 * The subset of the Scalar configuration TaskOps relies on.
 *
 * Scalar's published types are a union that does not expose every runtime
 * option (for example `agent`), so keep a small local contract that documents
 * exactly what this page sets.
 */
export type ScalarDocsConfiguration = {
  content: Record<string, unknown>;
  theme: string;
  darkMode: boolean;
  forceDarkModeState: "dark" | "light";
  telemetry: boolean;
  proxyUrl: string;
  hideClientButton: boolean;
  showDeveloperTools: "never";
  mcp: { disabled: boolean };
  agent: { disabled: boolean };
  persistAuth: boolean;
  documentDownloadType: "none";
  withDefaultFonts: boolean;
};

/**
 * Build the Scalar configuration for the TaskOps docs page.
 *
 * Keep this in one place so the zero-CDN and same-origin guarantees stay
 * testable: no request proxy, no telemetry, no external fonts, and Try-it-out
 * calls go straight to the BFF server declared in the OpenAPI document.
 */
export function buildScalarConfiguration(
  spec: Record<string, unknown>,
  dark: boolean,
): ScalarDocsConfiguration {
  return {
    content: spec,
    theme: "default",
    darkMode: dark,
    forceDarkModeState: dark ? "dark" : "light",
    telemetry: false,
    proxyUrl: "",
    hideClientButton: true,
    showDeveloperTools: "never",
    mcp: { disabled: true },
    agent: { disabled: true },
    persistAuth: true,
    documentDownloadType: "none",
    withDefaultFonts: false,
  };
}
