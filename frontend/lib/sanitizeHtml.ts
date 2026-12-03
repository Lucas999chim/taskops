import DOMPurify from "dompurify";

const EMAIL_ALLOWED_TAGS = [
  "p",
  "br",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ul",
  "ol",
  "li",
  "a",
  "blockquote",
  "code",
  "pre",
];

const EMAIL_ALLOWED_ATTR = ["href"];

// Only http, https, and mailto links survive; javascript, data, tel, relative,
// and protocol-relative URLs lose the href. The backend applies the same
// allowlist with nh3 before storing body_html.
const EMAIL_ALLOWED_URI = /^(?:https?:|mailto:)/i;

// DOMPurify's ALLOWED_ATTR is global, so drop href from any tag that is not
// a link; the backend allows only a[href].
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName !== "A" && node.hasAttribute("href")) {
    node.removeAttribute("href");
  }
});

export function sanitizeEmailHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: EMAIL_ALLOWED_TAGS,
    ALLOWED_ATTR: EMAIL_ALLOWED_ATTR,
    ALLOWED_URI_REGEXP: EMAIL_ALLOWED_URI,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}
