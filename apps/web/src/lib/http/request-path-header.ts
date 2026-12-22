/** Request header set by `proxy.ts` on HTML documents: pathname + search of the original request. */
export const REQUEST_PATH_HEADER = "x-beautonomi-request-path";

/** Same-origin relative path only, so the value is safe as a post-login redirect target. */
export function safeRelativeRequestPath(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  return value;
}
