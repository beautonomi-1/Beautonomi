export function trustCfConnectingIp(): boolean {
  const v = process.env.TRUST_CF_CONNECTING_IP;
  if (v === "true") return true;
  if (v === "false") return false;
  return process.env.VERCEL_ENV === "production";
}

export function getTrustedClientIp(headers: Headers): string | null {
  if (trustCfConnectingIp()) {
    const cf = headers.get("cf-connecting-ip")?.trim();
    if (cf) return cf;
  }
  const xff = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || headers.get("x-real-ip")?.trim() || null;
}