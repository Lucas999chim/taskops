// @vitest-environment node
import { describe, expect, it } from "vitest";

import { sanitizeEmailHtml } from "./sanitizeHtml";

// Regression guard: importing this module on the server must not register a
// DOM hook during module evaluation, and a server call has no DOM sink.
describe("sanitizeEmailHtml on the server", () => {
  it("imports without a DOM and returns an empty string", () => {
    expect(typeof window).toBe("undefined");
    expect(sanitizeEmailHtml("<p>Hello</p><script>alert(1)</script>")).toBe("");
  });
});
