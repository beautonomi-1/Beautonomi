import { useEffect, useState } from "react";
import { TURNSTILE_SITE_KEY } from "@/config/public-env";
import { fetchConfigBundle, getCachedConfigBundle } from "@/lib/config-bundle";

let runtimeSiteKey = "";
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function cachedBundleSiteKey(): string {
  return getCachedConfigBundle()?.captcha?.turnstile_site_key?.trim() ?? "";
}

/** Baked-in Expo key, then a key fetched from the public config bundle. */
export function readTurnstileSiteKey(): string {
  return TURNSTILE_SITE_KEY.trim() || runtimeSiteKey || cachedBundleSiteKey();
}

export function subscribeTurnstileSiteKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function ensureTurnstileSiteKey(): Promise<string> {
  const existing = readTurnstileSiteKey();
  if (existing) return existing;
  try {
    const bundle = await fetchConfigBundle();
    const next = bundle.captcha?.turnstile_site_key?.trim() ?? "";
    if (next) {
      runtimeSiteKey = next;
      notify();
    }
  } catch {
    // Login stays blocked until a key is available.
  }
  return readTurnstileSiteKey();
}

export function useTurnstileSiteKey(): { siteKey: string; loading: boolean } {
  const [siteKey, setSiteKey] = useState(readTurnstileSiteKey);
  const [loading, setLoading] = useState(() => !readTurnstileSiteKey());

  useEffect(() => {
    const unsubscribe = subscribeTurnstileSiteKey(() => {
      setSiteKey(readTurnstileSiteKey());
    });
    if (readTurnstileSiteKey()) {
      setLoading(false);
      return unsubscribe;
    }
    let cancelled = false;
    void ensureTurnstileSiteKey().finally(() => {
      if (cancelled) return;
      setSiteKey(readTurnstileSiteKey());
      setLoading(false);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return { siteKey, loading };
}
