import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusTag } from "@/components/StatusTag";

describe("StatusTag skipped state", () => {
  it("renders the Skipped label with the skip icon and neutral skipped tone", () => {
    const html = renderToStaticMarkup(<StatusTag status="skipped" />);
    expect(html).toContain("Skipped");
    expect(html).toContain('data-status="skipped"');
    expect(html).toContain("data-skip-icon");
    expect(html).toContain("--tone-skipped-bg");
    expect(html).toContain("--tone-skipped-border");
    expect(html).toContain("--tone-skipped-text");
    expect(html).not.toContain("--tone-cancelled");
  });

  it("keeps historical cancelled records labelled Cancelled without the skip icon", () => {
    const html = renderToStaticMarkup(<StatusTag status="cancelled" />);
    expect(html).toContain("Cancelled");
    expect(html).toContain("--tone-cancelled-bg");
    expect(html).not.toContain("data-skip-icon");
  });
});
