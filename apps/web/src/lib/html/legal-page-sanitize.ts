import { sanitizeRichPageHtml } from "@/lib/html/rich-page-html";

export function sanitizeLegalIntroHtml(raw: string): string {
  return sanitizeRichPageHtml(raw);
}

export function sanitizeLegalSections<T extends { title?: string; content?: string }>(sections: T[]): T[] {
  return sections.map((section) => ({
    ...section,
    content: section.content ? sanitizeRichPageHtml(section.content) : section.content,
  }));
}