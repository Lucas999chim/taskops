// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { sanitizeEmailHtml } from "./sanitizeHtml";

describe("sanitizeEmailHtml", () => {
  it("strips script, event handlers, and disallowed elements", () => {
    const clean = sanitizeEmailHtml(
      "<p>Hello</p><script>window.__pwned = true</script>" +
        '<img src="x" onerror="window.__pwned = true">' +
        '<svg onload="window.__pwned = true"></svg>' +
        "<style>p{color:red}</style>" +
        '<iframe src="https://evil.example"></iframe>',
    );
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("<img");
    expect(clean).not.toContain("<svg");
    expect(clean).not.toContain("<style");
    expect(clean).not.toContain("<iframe");
    expect(clean).not.toContain("onerror");
    expect(clean).not.toContain("onload");
    expect(clean).toContain("<p>Hello</p>");

    const holder = document.createElement("div");
    holder.innerHTML = clean;
    expect(holder.querySelector("script")).toBeNull();
    expect(holder.querySelector("img")).toBeNull();
    expect(holder.querySelector("iframe")).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("keeps basic formatting and safe links", () => {
    const clean = sanitizeEmailHtml(
      "<p><b>Bold</b> <i>it</i> <u>u</u><br>" +
        "<ul><li>one</li></ul><ol><li>two</li></ol>" +
        "<blockquote>q</blockquote><code>c</code><pre>p</pre>" +
        '<a href="https://example.com/x">h</a><a href="mailto:a@b.example">m</a></p>',
    );
    for (const fragment of [
      "<b>Bold</b>",
      "<i>it</i>",
      "<u>u</u>",
      "<br>",
      "<ul><li>one</li></ul>",
      "<ol><li>two</li></ol>",
      "<blockquote>q</blockquote>",
      "<code>c</code>",
      "<pre>p</pre>",
      'href="https://example.com/x"',
      'href="mailto:a@b.example"',
    ]) {
      expect(clean).toContain(fragment);
    }
  });

  it("drops data-* and aria-* attributes like the backend does", () => {
    const clean = sanitizeEmailHtml('<p data-role="admin" aria-label="note">hi</p>');
    expect(clean).not.toContain("data-role");
    expect(clean).not.toContain("aria-label");
    expect(clean).toContain("<p>hi</p>");
  });

  it("keeps href only on anchors", () => {
    const clean = sanitizeEmailHtml('<p href="https://example.com">p</p><a href="https://example.com">a</a>');
    expect(clean).toContain('<a href="https://example.com">a</a>');
    expect(clean).not.toContain('<p href');
  });

  it("drops javascript, data, tel, and relative links", () => {
    const clean = sanitizeEmailHtml(
      '<a href="javascript:alert(1)">j</a>' +
        '<a href="data:text/html,x">d</a>' +
        '<a href="tel:123">t</a>' +
        '<a href="/relative">r</a>' +
        '<a href="//evil.example/x">p</a>',
    );
    expect(clean).not.toContain("javascript:");
    expect(clean).not.toContain("data:");
    expect(clean).not.toContain("tel:");
    expect(clean).not.toContain('href="/relative"');
    expect(clean).not.toContain('href="//evil.example/x"');
  });
});

