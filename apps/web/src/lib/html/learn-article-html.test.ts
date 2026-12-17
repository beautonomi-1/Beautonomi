import { describe, expect, it } from "vitest";
import { sanitizeLearnArticleHtml } from "./learn-article-html";

describe("sanitizeLearnArticleHtml", () => {
  it("keeps YouTube iframe src on allowed host", () => {
    const html =
      '<div class="learn-embed-video"><iframe src="https://www.youtube-nocookie.com/embed/abc123" title="t"></iframe></div>';
    expect(sanitizeLearnArticleHtml(html)).toContain("youtube-nocookie.com");
  });

  it("drops iframe src on unknown host", () => {
    const html = '<iframe src="https://evil.example/embed"></iframe>';
    const out = sanitizeLearnArticleHtml(html);
    expect(out).not.toContain("evil.example");
    expect(out).not.toMatch(/src=/);
  });

  it("strips script tags", () => {
    expect(sanitizeLearnArticleHtml('<p>Hi</p><script>alert(1)</script>')).toBe("<p>Hi</p>");
  });

  it("strips onerror handlers and javascript: hrefs", () => {
    const out = sanitizeLearnArticleHtml(
      '<img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>',
    );
    expect(out).not.toMatch(/onerror/i);
    expect(out).not.toMatch(/javascript:/i);
  });

  it("strips evil iframe and svg onload", () => {
    const out = sanitizeLearnArticleHtml('<iframe src="https://evil.example"></iframe><svg onload="alert(1)"></svg>');
    expect(out).not.toContain("evil.example");
    expect(out).not.toMatch(/onload/i);
  });

  it("keeps data-learn-mockup and tables", () => {
    const html =
      '<div data-learn-mockup="hero"><table><tr><th>H</th><td>1</td></tr></table></div>';
    const out = sanitizeLearnArticleHtml(html);
    expect(out).toContain("data-learn-mockup");
    expect(out).toContain("<table>");
  });
});
