import sanitizeHtml from "sanitize-html";
import type { IOptions } from "sanitize-html";

function isAllowedEmbedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "calendly.com" || h.endsWith(".calendly.com")) return true;
  if (h === "zoho.com" || h.endsWith(".zoho.com")) return true;
  if (h === "zoho.eu" || h.endsWith(".zoho.eu")) return true;
  if (h === "zohopublic.com" || h.endsWith(".zohopublic.com")) return true;
  if (h === "zohobookings.com" || h.endsWith(".zohobookings.com")) return true;
  return false;
}

function isAllowedIframeSrc(src: string | undefined): boolean {
  if (!src?.trim()) return false;
  try {
    const u = new URL(src.trim());
    if (u.protocol !== "https:") return false;
    return isAllowedEmbedHostname(u.hostname);
  } catch {
    return false;
  }
}

const EMBED_IFRAME_SANITIZE: IOptions = {
  allowedTags: ["iframe", "div"],
  allowedAttributes: {
    iframe: [
      "src",
      "width",
      "height",
      "title",
      "allow",
      "allowfullscreen",
      "loading",
      "referrerpolicy",
      "frameborder",
      "style",
      "class",
    ],
    div: ["class", "style"],
  },
  transformTags: {
    iframe: (tagName, attribs) => {
      if (!isAllowedIframeSrc(attribs.src)) {
        return { tagName: "span", attribs: {}, text: "" };
      }
      return { tagName, attribs };
    },
  },
  disallowedTagsMode: "discard",
};

/** Zoho (and wrapper div) HTML for demo-booking embeds — iframe src must be https on approved hosts. */
export function sanitizeEmbedIframeHtml(raw: string): string {
  return sanitizeHtml(raw ?? "", EMBED_IFRAME_SANITIZE);
}