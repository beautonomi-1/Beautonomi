/** Browser signup: the public tenant for this host, when the page can load it. */
export async function signupWalletCurrencyFromBrowser(): Promise<string | undefined> {
  if (typeof window === "undefined") return undefined;
  try {
    const res = await fetch("/api/public/tenant-context", { credentials: "same-origin" });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { data?: { tenant?: { defaultCurrency?: string | null } } };
    const code = String(json?.data?.tenant?.defaultCurrency ?? "").trim().toUpperCase();
    return /^[A-Z]{3}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}
