import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { GlobalSectionBlock, PlaceholdersRulesBody } from "@/components/GuideContent";
import {
  ADVANCED_SETTINGS_GUIDE,
  PLACEHOLDERS_GUIDE,
  TRIGGER_RULES_GUIDE,
} from "@/lib/operatorGuide";

describe("GlobalSectionBlock", () => {
  it("renders trigger rules content in the trigger-rules section without placeholder content", () => {
    const html = renderToStaticMarkup(<GlobalSectionBlock sectionId="trigger-rules" />);

    expect(html).toContain('data-testid="guide-section-trigger-rules"');
    expect(html).toContain(`>${TRIGGER_RULES_GUIDE.title}<`);
    expect(html).toContain("Trigger rules comparison");
    expect(html).toContain("How evaluation works");
    for (const rule of TRIGGER_RULES_GUIDE.rules) expect(html).toContain(rule.rule);
    expect(html).not.toContain("Placeholder syntax");
    expect(html).not.toContain("Where placeholders expand");
  });

  it("renders placeholder content in the placeholders section without trigger rules content", () => {
    const html = renderToStaticMarkup(<GlobalSectionBlock sectionId="placeholders" />);

    expect(html).toContain('data-testid="guide-section-placeholders"');
    expect(html).toContain(`>${PLACEHOLDERS_GUIDE.title}<`);
    expect(html).toContain("Placeholder syntax");
    expect(html).toContain("Where placeholders expand");
    expect(html).not.toContain("Trigger rules comparison");
    expect(html).not.toContain("How evaluation works");
  });

  it("renders advanced settings content in the advanced section", () => {
    const html = renderToStaticMarkup(<GlobalSectionBlock sectionId="advanced" />);

    expect(html).toContain('data-testid="guide-section-advanced"');
    expect(html).toContain(`>${ADVANCED_SETTINGS_GUIDE.title}<`);
    expect(html).toContain("OPERATOR_TIMEOUT_MAX_SECONDS");
    expect(html).not.toContain("Placeholder syntax");
    expect(html).not.toContain("Trigger rules comparison");
  });

  it("keeps the combined drawer body covering both placeholders and trigger rules", () => {
    const html = renderToStaticMarkup(<PlaceholdersRulesBody showOperatorNote={false} />);

    expect(html).toContain("Placeholder syntax");
    expect(html).toContain("Where placeholders expand");
    expect(html).toContain("Trigger rules comparison");
    expect(html).toContain("How evaluation works");
  });
});
