import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  GlobalSectionBlock,
  OperatorGuideBody,
  PlaceholdersRulesBody,
} from "@/components/GuideContent";
import {
  ADVANCED_SETTINGS_GUIDE,
  OPERATOR_GUIDE,
  PLACEHOLDERS_GUIDE,
  TRIGGER_RULES_GUIDE,
} from "@/lib/operatorGuide";

describe("GlobalSectionBlock", () => {
  it("renders trigger rules content in the trigger-rules section without placeholder content", () => {
    const html = renderToStaticMarkup(<GlobalSectionBlock sectionId="trigger-rules" />);

    expect(html).toContain('data-testid="guide-section-trigger-rules"');
    expect(html).toContain(`>${TRIGGER_RULES_GUIDE.title}<`);
    expect(html).toContain("Trigger rules comparison");
    expect(html).toContain("When to use");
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
  });

  it("renders plain-language advanced settings without internal backend env var names", () => {
    const html = renderToStaticMarkup(<GlobalSectionBlock sectionId="advanced" />);

    expect(html).toContain('data-testid="guide-section-advanced"');
    expect(html).toContain(`>${ADVANCED_SETTINGS_GUIDE.title}<`);
    expect(html).toContain("24 hours");
    expect(html).toContain("86,400");
    expect(html).not.toContain("OPERATOR_TIMEOUT_MAX_SECONDS");
    expect(html).not.toContain("NODE_DEFAULT_TIMEOUT_SECONDS");
    expect(html).not.toContain("first_started_at");
    expect(html).not.toContain("failure_cause");
    expect(html).not.toContain("Placeholder syntax");
    expect(html).not.toContain("Trigger rules comparison");
  });

  it("keeps the combined drawer body covering both placeholders and trigger rules", () => {
    const html = renderToStaticMarkup(<PlaceholdersRulesBody showOperatorNote={false} />);

    expect(html).toContain("Placeholder syntax");
    expect(html).toContain("Where placeholders expand");
    expect(html).toContain("Trigger rules comparison");
  });
});

describe("OperatorGuideBody layout order", () => {
  it("renders Quick example above Parameters, copyable XCom outputs, and collapsed Notes & limits", () => {
    const html = renderToStaticMarkup(<OperatorGuideBody entry={OPERATOR_GUIDE.sql_execute} />);

    const exampleIdx = html.indexOf('data-testid="guide-quick-examples"');
    const paramsIdx = html.indexOf('data-testid="guide-parameters-section"');
    const xcomIdx = html.indexOf('data-testid="guide-xcom-section"');
    const notesIdx = html.indexOf('data-testid="guide-notes-limits"');

    expect(exampleIdx).toBeGreaterThan(-1);
    expect(paramsIdx).toBeGreaterThan(exampleIdx);
    expect(xcomIdx).toBeGreaterThan(paramsIdx);
    expect(notesIdx).toBeGreaterThan(xcomIdx);

    expect(html).toContain("{{ xcom.&lt;node&gt;.scalar }}");
    expect(html).toContain("{{ xcom.&lt;node&gt;.first_row }}");

    const detailsTagMatch = html.match(/<details[^>]*data-testid="guide-notes-limits"[^>]*>/);
    expect(detailsTagMatch).not.toBeNull();
    expect(detailsTagMatch![0]).not.toMatch(/\bopen(=|\s|>)/);
  });
});
